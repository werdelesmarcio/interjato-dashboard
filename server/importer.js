import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { PDFParse } from "pdf-parse";
import mammoth from "mammoth";
import JSZip from "jszip";
import * as cheerio from "cheerio";
import { JSDOM } from "jsdom";
import DOMPurify from "dompurify";

const CODE_PATTERN = /(?:^|[^A-Za-z0-9])((?:POL|PG|IT|REG)(?:[-\s_])?\d{2,})(?=$|[^A-Za-z0-9])/i;
const MSGSI_SOA_PATTERN = /(?:^|[^A-Za-z0-9])(MSGSI|SOA)(?=$|[^A-Za-z0-9])/i;

const domWindow = new JSDOM("").window;
const purify = DOMPurify(domWindow);
const KNOWN_SPREADSHEET_HEADERS = [
  "seq", "fonte", "risco", "area", "comentario", "gravidade", "probabilidade",
  "significancia", "controlesexistentes", "eficcontroles", "niveldecisao", "plano",
];

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function spreadsheetHeaderIndex(rows) {
  const scoreRow = (row) => row.reduce((score, cell) => {
    const normalized = String(cell || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return score + Number(KNOWN_SPREADSHEET_HEADERS.some((header) => normalized === header || normalized.startsWith(header)));
  }, 0);
  const scores = rows.map(scoreRow);
  const bestScore = Math.max(...scores, 0);
  return bestScore >= 3 ? scores.indexOf(bestScore) : 0;
}

async function repairDocxFieldMarkers(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const documentXml = zip.file("word/document.xml");
  if (!documentXml) return buffer;

  const xml = await documentXml.async("string");
  let fieldDepth = 0;
  let repaired = false;
  const normalizedXml = xml.replace(/<w:fldChar\b[^>]*\/?\s*>/g, (tag) => {
    const type = tag.match(/\bw:fldCharType=["']([^"']+)["']/)?.[1];
    if (type === "begin") {
      fieldDepth += 1;
      return tag;
    }
    if (type === "separate" && fieldDepth === 0) {
      repaired = true;
      return "";
    }
    if (type === "end") {
      if (fieldDepth === 0) {
        repaired = true;
        return "";
      }
      fieldDepth -= 1;
    }
    return tag;
  });

  if (!repaired) return buffer;
  zip.file("word/document.xml", normalizedXml);
  return zip.generateAsync({ type: "nodebuffer" });
}

async function extractSpreadsheet(buffer) {
  const zip = await JSZip.loadAsync(buffer, { checkCRC32: true });
  const parseXml = async (filePath) => {
    const file = zip.file(filePath);
    if (!file) return null;
    const xml = await file.async("string");
    return new JSDOM(xml, { contentType: "text/xml" }).window.document;
  };
  const workbookXml = await parseXml("xl/workbook.xml");
  const relsXml = await parseXml("xl/_rels/workbook.xml.rels");
  if (!workbookXml || !relsXml) throw new Error("Arquivo XLSX inválido ou corrompido.");

  const relTargets = new Map(Array.from(relsXml.getElementsByTagName("Relationship"), (rel) => [rel.getAttribute("Id"), rel.getAttribute("Target")]));
  const sharedXml = await parseXml("xl/sharedStrings.xml");
  const sharedStrings = sharedXml
    ? Array.from(sharedXml.getElementsByTagName("si"), (item) => Array.from(item.getElementsByTagName("t"), (node) => node.textContent || "").join(""))
    : [];
  const sheetEntries = Array.from(workbookXml.getElementsByTagName("sheet"));
  const worksheets = sheetEntries.slice(0, 30);
  const textSections = [];
  const htmlSections = [];
  let remainingCells = 20000;
  let truncated = sheetEntries.length > worksheets.length;

  for (const sheet of worksheets) {
    const relationId = sheet.getAttribute("r:id");
    let target = relTargets.get(relationId);
    if (!target) continue;
    const sheetPath = target.startsWith("/") ? target.slice(1) : `xl/${target.replace(/^\.\//, "")}`;
    const sheetXml = await parseXml(path.posix.normalize(sheetPath));
    if (!sheetXml) continue;
    const rows = [];
    const rowNodes = Array.from(sheetXml.getElementsByTagName("row"));
    if (rowNodes.length > 500) truncated = true;
    for (const rowNode of rowNodes.slice(0, 500)) {
      if (remainingCells <= 0) { truncated = true; break; }
      const cells = Array.from(rowNode.getElementsByTagName("c")).slice(0, 100);
      if (rowNode.getElementsByTagName("c").length > 100) truncated = true;
      const values = [];
      for (const cell of cells) {
        if (remainingCells <= 0) { truncated = true; break; }
        remainingCells -= 1;
        const ref = cell.getAttribute("r") || "A1";
        const colLetters = ref.match(/^[A-Z]+/i)?.[0]?.toUpperCase() || "A";
        const colIndex = Array.from(colLetters).reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
        if (colIndex >= 100) { truncated = true; continue; }
        const valueNode = cell.getElementsByTagName("v")[0];
        const inlineText = Array.from(cell.getElementsByTagName("t"), (node) => node.textContent || "").join("");
        const raw = valueNode?.textContent || "";
        const value = cell.getAttribute("t") === "s" ? (sharedStrings[Number(raw)] || "") : cell.getAttribute("t") === "inlineStr" ? inlineText : raw;
        values[colIndex] = value;
      }
      if (values.some(Boolean)) rows.push(values);
    }
    const name = sheet.getAttribute("name") || "Planilha";
    textSections.push([name, ...rows.map((row) => row.map((value) => value || "").join(" | "))].join("\n"));
    const headerIndex = spreadsheetHeaderIndex(rows);
    const headerRow = rows[headerIndex] || [];
    const preambleRows = rows.slice(0, headerIndex).map((row) => row.filter(Boolean).join(" | ")).filter(Boolean);
    const bodyRows = rows.filter((_, index) => index !== headerIndex && index >= headerIndex);
    const preambleHtml = preambleRows.map((line) => `<p>${escapeHtml(line)}</p>`).join("");
    htmlSections.push(`<section><h2>${escapeHtml(name)}</h2>${preambleHtml ? `<div class="sheet-preamble">${preambleHtml}</div>` : ""}<div class="spreadsheet-scroll"><table><thead><tr>${Array.from({ length: Math.max(1, headerRow.length) }, (_, index) => `<th>${escapeHtml(headerRow[index] || "")}</th>`).join("")}</tr></thead><tbody>${bodyRows.map((row) => `<tr>${Array.from({ length: Math.max(1, row.length) }, (_, index) => `<td>${escapeHtml(row[index] || "")}</td>`).join("")}</tr>`).join("")}</tbody></table></div></section>`);
  }

  const note = truncated ? "\n[Prévia limitada: a planilha contém mais dados do que os exibidos.]" : "";
  return {
    text: `${textSections.join("\n\n")}${note}`,
    html: `${htmlSections.join("")}${truncated ? `<p>${escapeHtml(note.trim())}</p>` : ""}`,
  };
}

const FOLDER_CATEGORIES = {
  ITs: "Instrução de Trabalho",
  PGs: "Procedimento",
  PLs: "Continuidade",
  POLs: "Política",
  REGs: "Registros",
  "MSGSI, SoA": "Manual",
  Outros: "Outros",
};

export function isStandardDocumentCode(code) {
  const normalized = String(code || "").normalize("NFC").trim();
  return CODE_PATTERN.test(normalized) || MSGSI_SOA_PATTERN.test(normalized);
}

function categoryFor(code, relativeSource = "") {
  const upper = String(code || "").normalize("NFC").toUpperCase().replace(/[\s_]+/g, "-");
  if (/^POL-\d{2,}/.test(upper)) return "Política";
  if (/^IT-\d{2,}/.test(upper)) return "Instrução de Trabalho";
  if (/^PG-\d{2,}/.test(upper)) return "Procedimento";
  if (/^REG-\d{2,}/.test(upper)) return "Registros";
  if (upper === "SOA" || /(?:^|[^A-Z0-9])SOA(?=$|[^A-Z0-9])/.test(upper)) return "Declaração de Aplicabilidade";
  if (upper === "MSGSI" || /(?:^|[^A-Z0-9])MSGSI(?=$|[^A-Z0-9])/.test(upper)) return "Manual";

  const topFolder = String(relativeSource || "").split(/[\\/]/)[0];
  return FOLDER_CATEGORIES[topFolder] || "Outros";
}

function cleanCasing(str) {
  if (!str) return "";
  const cleanStr = str.replace(/\s+/g, " ").trim();
  const prepositions = ["de", "da", "do", "das", "dos", "e", "em", "para", "por", "com", "o", "a", "os", "as", "um", "uma"];
  
  return cleanStr
    .toLowerCase()
    .split(/\s+/)
    .map((word, index) => {
      if (index > 0 && prepositions.includes(word)) return word;
      // Preservar siglas conhecidas em maiúsculo
      const cleanWord = word.replace(/[^a-z0-9]/gi, "");
      if (["soc", "sgi", "iso", "iec", "okr", "ripd", "zabbix", "ddos"].includes(cleanWord)) return word.toUpperCase();
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function extractTitle(html, text, filePath, code) {
    if (!isStandardDocumentCode(code)) {
      return path.basename(filePath, path.extname(filePath)).trim();
    }

    const cleanCode = (code || "").toUpperCase().replace(/[\s\-_]+/g, "");
    
    // Mapeamento de Overrides para casos excepcionais de formatação complexa ou arquivos externos
    const overrides = {
      "IT09": "Elaboração de Relatos de Serviços",
      "PG19": "Proteção de Dados Pessoais",
      "REG16": "Levantamento de Requisitos Legais Aplicáveis",
      "REG17": "Plano de Ação para Controle de Riscos",
      "SOA": "Declaração de Aplicabilidade (SoA)",
      "POL02": "Controle de Segurança Física",
    };

    if (overrides[code]) return overrides[code];
    if (overrides[cleanCode]) return overrides[cleanCode];

    let title = "";

    // Tratamento especial para Planos de Continuidade (PL) extraírem o título correto que vem depois de "PLANO DE CONTINUIDADE"
    if (code && code.toUpperCase().startsWith("PL")) {
        const cleanText = text.replace(/\r?\n/g, " ").replace(/\s+/g, " ");
        const match = cleanText.match(/PLANO DE CONTINUIDADE\s+([^0-9]+?)\s+PL\s*-\s*\d+/i);
        if (match && match[1]) {
            return `Plano de Continuidade - ${cleanCasing(match[1].trim())}`;
        }
    }

    // Heurística de multi-linhas para PDFs corporativos (IT-03, MSGSI, PG-06)
    if (code) {
        // Encontrar o código do documento no texto, aceitando espaços opcionais ao redor do hífen
        const codeRegex = new RegExp(code.replace(/[-\s_]/g, "\\s*[-\\s_]?\\s*"), "i");
        const codeIndex = text.search(codeRegex);
        if (codeIndex > 0 && codeIndex < 1000) {
            const preCodeText = text.substring(0, codeIndex);
            const lines = preCodeText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const cleanLines = lines.filter(l => {
                if (/^\d+$/.test(l)) return false; // Excluir número de página isolado "1"
                if (/^(REV|DATA|APROVADO|REVISÃO|CÓDIGO|ELABORAÇÃO)/i.test(l)) return false;
                return true;
            });
            // Pegar as últimas duas linhas se a penúltima linha terminar com conjunção/preposição ou hífen
            if (cleanLines.length >= 2) {
                const penult = cleanLines[cleanLines.length - 2];
                const last = cleanLines[cleanLines.length - 1];
                if (penult.endsWith("-") || /\b(?:de|da|do|das|dos|e|em|para|por|com|o|a|os|as)$/i.test(penult)) {
                    const joined = penult.endsWith("-") ? `${penult}${last}` : `${penult} ${last}`;
                    title = joined;
                } else {
                    title = last;
                }
            } else if (cleanLines.length === 1) {
                title = cleanLines[0];
            }
        }
    }

    if (!title && html) {
        const $ = cheerio.load(html);
        const firstTable = $("table").first();
        if (firstTable.length) {
            const firstRow = firstTable.find("tr").first();
            title = firstRow.find("td, th").first().text().replace(/\s+/g, " ").trim();
            if (!title || /\b(?:POL|PL|PG|IT|REG)[-_]\d{2,}\b/i.test(title)) {
                title = firstTable.find("td, th").toArray()
                    .map((cell) => $(cell).text().replace(/\s+/g, " ").trim())
                    .find((cell) => cell.length > 5 && !/\b(?:POL|PL|PG|IT|REG)[-_]\d{2,}\b/i.test(cell)) || "";
            }
        }
    }
    
    if (title && title.length > 5) {
        title = title.replace(CODE_PATTERN, "").replace(/\s+/g, " ").trim();
    }

    if (!title) {
        if (code === "SOA") return "Declaração de aplicabilidade (SoA)";

        const headerText = text.substring(0, 1500);
        const headerLines = headerText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const titleLine = headerLines.find(line =>
            line.length > 5 && line.length < 120 &&
            !/^(REV|DATA|APROVADO|REVISÃO|CÓDIGO|ELABORAÇÃO)/i.test(line) &&
            !/^\d{2}\/\d{2}\/\d{4}$/.test(line) && !/^\d+$/.test(line) &&
            !/^--\s*\d+\s+of\s+\d+\s*--$/i.test(line)
        );
        title = (titleLine || '').trim() || path.basename(filePath, path.extname(filePath));
    }

    // Limpeza final de códigos redundantes, hifens e revisões ao final do título
    title = title
      .replace(/^[\s-]*--\s*\d+\s+of\s+\d+\s*--\s*/i, "") // Remove cabeçalhos redundantes de paginação
      .replace(/\s+(?:POL|PL|PG|IT|REG|R)[-_\s]?\d{2,}.*$/i, "") // Remove sufixos como "IT-04", "PG-01", etc.
      .replace(/\s+REV\s+\d+.*$/i, "") // Remove "REV 0", "REV 6"
      .replace(/\s+R\s*\d+\s*$/i, "") // Remove "R_20" residual
      .trim();

    return cleanCasing(title);
}

function extractRevisionData(text) {
    const headerEndMarker = "OBJETIVO";
    const headerText = text.substring(0, text.toUpperCase().indexOf(headerEndMarker) > -1 ? text.toUpperCase().indexOf(headerEndMarker) : 1500);
    const revisions = [];
    
    // Normalizar quebras de linha e espaços para capturar revisões de forma robusta
    const lines = headerText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let parsingRevs = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^REV\s+DATA\s+MOTIVO/i.test(line)) {
            parsingRevs = true;
            continue;
        }
        if (/^REV\s+DATA\s+APROVAÇÃO/i.test(line) || /^SUMÁRIO/i.test(line) || /^1\.\s+RESUMO/i.test(line)) {
            parsingRevs = false;
        }

        if (parsingRevs) {
            // Tenta casar padrão de linha de revisão: Número da Rev (0-9) + Data (DD/MM/AAAA) + Motivo/Detalhes
            const match = line.match(/^(\d+)\s+(\d{2}\/\d{2}\/\d{4})\s+(.+)$/);
            if (match) {
                let revNum = match[1];
                let dateStr = match[2];
                let motivoStr = match[3];

                // Verificar se a próxima linha complementa o motivo (ex: quebras de linha em "Reaprovação do / documento")
                if (i + 1 < lines.length && !/^\d+\s+\d{2}\/\d{2}\/\d{4}/.test(lines[i + 1]) && !/^REV\s+DATA/i.test(lines[i + 1])) {
                    const nextLine = lines[i + 1];
                    if (!/^(Gerente|Diretor|CEO|Nenhum|Inserido|Atualizados)/i.test(nextLine) && nextLine.length < 30) {
                        motivoStr += " " + nextLine;
                        i++;
                    }
                }

                if (motivoStr && !/^(Gerente|Diretor|CEO)/i.test(motivoStr)) {
                    revisions.push({ rev: revNum, data: dateStr, motivo: motivoStr.trim(), itens: "" });
                }
            }
        }
    }

    return { revisions };
}

async function extractAndProcessContent(filePath) {
    const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB

    const stats = await fs.stat(filePath);
    if (stats.size > MAX_FILE_SIZE_BYTES) {
        throw new Error(`Arquivo excede o limite de tamanho de ${MAX_FILE_SIZE_BYTES / 1024 / 1024} MB.`);
    }

    const buffer = await fs.readFile(filePath);
    const extension = path.extname(filePath).toLowerCase();

    let rawText, rawHtml;

    if (extension === ".pdf") {
        const data = await new PDFParse({ data: buffer }).getText();
        rawText = data.text;
        rawHtml = rawText.split(/\n\s*\n/).map(p => `<p>${escapeHtml(p.replace(/\r?\n/g, ' ').trim())}</p>`).join('');
    } else if (extension === ".docx") {
        const mammothBuffer = await repairDocxFieldMarkers(buffer);
        const [textResult, htmlResult] = await Promise.all([
            mammoth.extractRawText({ buffer: mammothBuffer }),
            mammoth.convertToHtml({ buffer: mammothBuffer,
                styleMap: [
                    "p[style-name^='Header'] => !", 
                    "p[style-name^='Footer'] => !",
                ],
                ignoreEmptyParagraphs: false,
            }),
        ]);
        rawText = textResult.value;
        rawHtml = htmlResult.value;
    } else if (extension === ".xlsx") {
        const extracted = await extractSpreadsheet(buffer);
        rawText = extracted.text;
        rawHtml = extracted.html;
    } else {
        throw new Error('Unsupported file type');
    }

    const $ = cheerio.load(rawHtml);
    const titleHtml = $.html();

    return { buffer, text: rawText, titleHtml, html: $.html() };
}

export function sanitizeSavedFileName(fileName) {
  return Array.from(path.basename(String(fileName || "").normalize("NFC").trim()))
    .filter((ch) => ch.charCodeAt(0) >= 32 && !'<>:"/\\|?*'.includes(ch))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractDocumentId(filePath) {
  const baseFile = path.basename(String(filePath || "").normalize("NFC"));
  const codeMatch = baseFile.match(CODE_PATTERN);
  if (codeMatch?.[1]) {
    return codeMatch[1].toUpperCase();
  }
  const stem = path.basename(baseFile, path.extname(baseFile)).replace(/\s+/g, " ").trim();
  if (stem.toUpperCase() === "MSGSI") return "MSGSI";
  if (stem.toUpperCase() === "SOA") return "SoA";
  return stem;
}

export const ALLOWED_UPLOAD_FOLDERS = new Set([
  "ITs",
  "PGs",
  "POLs",
  "REGs",
  "MSGSI, SoA",
  "Outros",
]);

export function folderForDocumentId(documentIdOrFileName) {
  const normalized = String(documentIdOrFileName || "").normalize("NFC").trim();
  const stem = path.basename(normalized, path.extname(normalized));
  const codeMatch = stem.match(CODE_PATTERN);
  if (codeMatch?.[1]) {
    const prefix = codeMatch[1].toUpperCase().replace(/[^A-Z]/g, "");
    if (prefix === "IT") return "ITs";
    if (prefix === "PG") return "PGs";
    if (prefix === "POL") return "POLs";
    if (prefix === "REG") return "REGs";
  }
  if (MSGSI_SOA_PATTERN.test(stem)) {
    return "MSGSI, SoA";
  }
  return "Outros";
}

export function resolveUploadTarget({ targetFolder, fileName }) {
  const safeFileName = sanitizeSavedFileName(fileName);
  const ext = path.extname(safeFileName).toLowerCase();
  const baseName = path.basename(safeFileName, ext).trim();
  if (!safeFileName || !baseName || baseName.startsWith(".") || ![".pdf", ".docx", ".xlsx"].includes(ext)) {
    return { error: "Nome ou extensão de arquivo inválida. Envie um arquivo salvo com nome válido (.pdf, .docx ou .xlsx).", status: 400 };
  }

  const documentId = extractDocumentId(safeFileName);
  const expectedFolder = folderForDocumentId(safeFileName);
  const requestedFolder = String(targetFolder || "").trim();
  const folder = requestedFolder || expectedFolder;

  if (!ALLOWED_UPLOAD_FOLDERS.has(folder)) {
    return { error: "Pasta de destino inválida.", status: 400 };
  }
  if (folder !== expectedFolder) {
    return { error: `O documento "${documentId}" deve ser salvo na pasta "${expectedFolder}".`, status: 400 };
  }

  return { safeFileName, ext, documentId, targetFolder: folder };
}

export async function computeFileHash(filePath) {
    const buffer = await fs.readFile(filePath);
    return crypto.createHash("sha256").update(buffer).digest("hex");
}

export async function importDocument(filePath, documentsRoot) {
    const { buffer, text, titleHtml, html: rawHtml } = await extractAndProcessContent(filePath);

    // Sanitize HTML content to prevent XSS
    const html = purify.sanitize(rawHtml);
  
    const id = extractDocumentId(filePath);
    const sourceFile = path.relative(documentsRoot, filePath);
    const category = categoryFor(id, sourceFile);
    const title = extractTitle(titleHtml, text, filePath, id);
  const { revisions } = extractRevisionData(text);
  const date = revisions.at(-1)?.data || text.match(/\b(\d{2}\/\d{2}\/\d{4})\b/)?.[1] || new Date().toLocaleDateString('pt-BR');
  const revision = revisions.at(-1)?.rev || "0";

  return {
    id,
    title,
    category,
    icon: category === "Política" ? "ListChecks" : category === "Capacidade" ? "Gauge" : category === "Instrução de Trabalho" ? "Database" : category === "Registros" ? "ScrollText" : "FileText",
    rev: revision,
    date,
    approvedBy: "Não identificado",
    revisoes: revisions.length ? revisions : [{ rev: revision, data: date, motivo: "Importado do documento", itens: "" }],
    contentHtml: html,
    sourceFile,
    sourceHash: crypto.createHash("sha256").update(buffer).digest("hex"),
    updatedAt: new Date().toISOString(),
  };
}
