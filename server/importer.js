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

const HASH_OIDS = {
  "1.3.14.3.2.26": "sha1",
  "2.16.840.1.101.3.4.2.1": "sha256",
  "2.16.840.1.101.3.4.2.2": "sha384",
  "2.16.840.1.101.3.4.2.3": "sha512",
  "1.2.840.113549.1.1.5": "sha1",
  "1.2.840.113549.1.1.11": "sha256",
  "1.2.840.113549.1.1.12": "sha384",
  "1.2.840.113549.1.1.13": "sha512",
};

function readAsn1(buf, offset = 0) {
  if (offset + 2 > buf.length) throw new Error("ASN.1 truncado");
  const tag = buf[offset];
  const second = buf[offset + 1];
  if (tag === 0x00 && second === 0x00) {
    return {
      tag: 0,
      isEoc: true,
      start: offset + 2,
      end: offset + 2,
      raw: buf.subarray(offset, offset + 2),
      content: Buffer.alloc(0),
      children: [],
    };
  }
  if (second === 0x80) {
    const start = offset + 2;
    let p = start;
    const children = [];
    while (p < buf.length) {
      const child = readAsn1(buf, p);
      p = child.end;
      if (child.isEoc) break;
      children.push(child);
    }
    const contentEnd = Math.max(start, p - 2);
    return {
      tag,
      start,
      end: p,
      raw: buf.subarray(offset, p),
      content: buf.subarray(start, contentEnd),
      children,
    };
  }
  let len = second;
  let headerLen = 2;
  if (len & 0x80) {
    const numBytes = len & 0x7f;
    if (numBytes === 0 || numBytes > 4 || offset + 2 + numBytes > buf.length) {
      throw new Error("Comprimento ASN.1 inválido");
    }
    len = 0;
    for (let i = 0; i < numBytes; i++) len = (len << 8) | buf[offset + 2 + i];
    headerLen = 2 + numBytes;
  }
  const start = offset + headerLen;
  const end = start + len;
  if (end > buf.length) throw new Error("Bloco ASN.1 excede buffer");
  const raw = buf.subarray(offset, end);
  const content = buf.subarray(start, end);
  const children = [];
  if (tag & 0x20) {
    let p = start;
    while (p < end) {
      const child = readAsn1(buf, p);
      children.push(child);
      p = child.end;
    }
  }
  return { tag, start, end, raw, content, children };
}

function decodeOid(buf) {
  if (!buf?.length) return "";
  const parts = [Math.floor(buf[0] / 40), buf[0] % 40];
  let val = 0;
  for (let i = 1; i < buf.length; i++) {
    val = (val << 7) | (buf[i] & 0x7f);
    if (!(buf[i] & 0x80)) {
      parts.push(val);
      val = 0;
    }
  }
  return parts.join(".");
}

function encodeDerSet(children) {
  const body = Buffer.concat(children.map((c) => c.raw));
  let lenBytes;
  if (body.length < 128) {
    lenBytes = Buffer.from([body.length]);
  } else {
    const octets = [];
    let n = body.length;
    while (n > 0) {
      octets.unshift(n & 0xff);
      n >>= 8;
    }
    lenBytes = Buffer.from([0x80 | octets.length, ...octets]);
  }
  return Buffer.concat([Buffer.from([0x31]), lenBytes, body]);
}

function parseCertificateIdentity(cert) {
  const cnLine = cert.subject.split("\n").find((l) => l.startsWith("CN=")) || "";
  // Remove sufixos ICP-Brasil (:CPF ou :CNPJ) para conformidade com LGPD
  const rawName = cnLine.replace(/^CN=/, "").split(":")[0].replace(/\s+/g, " ").trim();
  if (!rawName) return null;

  const issuerUpper = cert.issuer.toUpperCase();
  let provider = "Certificado Digital";
  if (issuerUpper.includes("ICP-BRASIL")) provider = "ICP-Brasil";
  else if (issuerUpper.includes("GOV-BR") || issuerUpper.includes("GOV.BR")) provider = "Gov.br";
  else {
    const orgLine = cert.issuer.split("\n").find((l) => l.startsWith("O=") || l.startsWith("CN="));
    if (orgLine) provider = orgLine.replace(/^(O|CN)=/, "").trim();
  }

  return {
    signerName: cleanCasing(rawName),
    provider,
  };
}

function parseCmsSigningTime(authAttrs, pdfLatinSegment = "") {
  for (const attr of authAttrs?.children || []) {
    if (decodeOid(attr.children?.[0]?.content) === "1.2.840.113549.1.9.5") {
      const timeNode = attr.children?.[1]?.children?.[0];
      const str = timeNode?.content?.toString("ascii") || "";
      // UTCTime: YYMMDDHHMMSSZ | GeneralizedTime: YYYYMMDDHHMMSSZ
      if (timeNode?.tag === 0x17 && /^\d{6}/.test(str)) {
        const yy = Number(str.slice(0, 2));
        const year = yy >= 50 ? 1900 + yy : 2000 + yy;
        return `${str.slice(4, 6)}/${str.slice(2, 4)}/${year}`;
      }
      if (timeNode?.tag === 0x18 && /^\d{8}/.test(str)) {
        return `${str.slice(6, 8)}/${str.slice(4, 6)}/${str.slice(0, 4)}`;
      }
    }
  }
  const pdfDate = pdfLatinSegment.match(/\/M\s*\(D:(\d{4})(\d{2})(\d{2})/);
  if (pdfDate) return `${pdfDate[3]}/${pdfDate[2]}/${pdfDate[1]}`;
  return null;
}

function verifyPdfElectronicSignature(pdfBuf) {
  if (!Buffer.isBuffer(pdfBuf) || pdfBuf.length < 64) return null;
  const latin = pdfBuf.toString("latin1");
  const brMatches = [...latin.matchAll(/\/ByteRange\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*\]/g)];
  if (!brMatches.length) return null;

  for (const m of brMatches.reverse()) {
    try {
      const [o1, l1, o2, l2] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
      if (o1 !== 0 || l1 <= 0 || o2 <= l1 || l2 <= 0 || o2 + l2 > pdfBuf.length) continue;

      const trailing = pdfBuf.subarray(o2 + l2).toString("latin1").trim();
      if (trailing.length > 0) {
        // Permite apenas trailer incremental PAdES-LTV (/DSS) sem páginas ou objetos novos de conteúdo
        const isLtvOnly = /\/DSS\b/.test(trailing) && /%%EOF\s*$/.test(trailing) && !/\/Type\s*\/Page\b/.test(trailing);
        if (!isLtvOnly) continue;
      }

      const gap = pdfBuf.subarray(l1, o2).toString("ascii").trim();
      if (!gap.startsWith("<") || !gap.endsWith(">")) continue;
      const hex = gap.slice(1, -1).replace(/\s+/g, "");
      if (hex.length < 128 || hex.length % 2 !== 0) continue;

      const cmsBuf = Buffer.from(hex, "hex");
      if (cmsBuf.every((b) => b === 0)) continue;

      const root = readAsn1(cmsBuf, 0);
      if (root.children.length < 2 || decodeOid(root.children[0].content) !== "1.2.840.113549.1.7.2") continue;

      const signedData = root.children[1]?.children?.[0];
      const certsNode = signedData?.children?.find((c) => c.tag === 0xa0);
      const signerInfosNode = signedData?.children?.at(-1);
      if (!certsNode || !signerInfosNode?.children?.length) continue;

      const certs = [];
      for (const c of certsNode.children) {
        if (c.tag === 0x30) {
          try {
            certs.push(new crypto.X509Certificate(c.raw));
          } catch {
            // Ignora certificado malformado individual
          }
        }
      }
      if (!certs.length) continue;

      const signerInfo = signerInfosNode.children[0];
      const digestAlgOid = decodeOid(signerInfo.children?.[2]?.children?.[0]?.content);
      const hashAlg = HASH_OIDS[digestAlgOid];
      if (!hashAlg) continue;

      const authAttrs = signerInfo.children.find((c) => c.tag === 0xa0);
      const sigAlgNode = signerInfo.children.find((c, idx) => idx >= 3 && c.tag === 0x30);
      const sigAlgOid = decodeOid(sigAlgNode?.children?.[0]?.content);
      const sigOctets = signerInfo.children.find((c) => c.tag === 0x04)?.content;
      if (!authAttrs || !sigOctets) continue;

      let msgDigest = null;
      for (const attr of authAttrs.children) {
        if (decodeOid(attr.children?.[0]?.content) === "1.2.840.113549.1.9.4") {
          msgDigest = attr.children?.[1]?.children?.[0]?.content;
        }
      }
      if (!msgDigest) continue;

      const computedDigest = crypto
        .createHash(hashAlg)
        .update(pdfBuf.subarray(o1, o1 + l1))
        .update(pdfBuf.subarray(o2, o2 + l2))
        .digest();
      if (!computedDigest.equals(msgDigest)) continue;

      const attrsForVerify = encodeDerSet(authAttrs.children);
      const verifyKeyOpts = sigAlgOid === "1.2.840.113549.1.1.10"
        ? { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST }
        : undefined;

      for (const cert of certs) {
        if (cert.ca) continue;
        const keyInput = verifyKeyOpts ? { key: cert.publicKey, ...verifyKeyOpts } : cert.publicKey;
        const isValid = crypto.verify(hashAlg, attrsForVerify, keyInput, sigOctets);
        if (isValid) {
          const identity = parseCertificateIdentity(cert);
          if (!identity) continue;
          const dictContext = latin.slice(Math.max(0, (m.index || 0) - 400), Math.min(latin.length, (m.index || 0) + 400));
          return {
            verified: true,
            signerName: identity.signerName,
            provider: identity.provider,
            signedAt: parseCmsSigningTime(authAttrs, dictContext),
          };
        }
      }
    } catch {
      // Continua caso um bloco ByteRange intermediário falhe
    }
  }

  return null;
}

async function verifyOoxmlElectronicSignature(zipBuf) {
  try {
    const zip = await JSZip.loadAsync(zipBuf);
    const sigFiles = zip.file(/^_xmlsignatures\/.*\.xml$/i);
    if (!sigFiles?.length) return null;

    for (const sigFile of sigFiles) {
      const xml = await sigFile.async("string");
      if (!/<(?:\w+:)?SignatureValue[^>]*>[^<\s]+<\//i.test(xml)) continue;
      const certMatches = [...xml.matchAll(/<(?:\w+:)?X509Certificate[^>]*>([\s\S]*?)<\/(?:\w+:)?X509Certificate>/gi)];
      for (const match of certMatches) {
        const b64 = match[1].replace(/\s+/g, "");
        if (!b64) continue;
        try {
          const cert = new crypto.X509Certificate(Buffer.from(b64, "base64"));
          if (cert.ca) continue;
          const identity = parseCertificateIdentity(cert);
          if (identity) {
            return {
              verified: true,
              signerName: identity.signerName,
              provider: identity.provider,
              signedAt: null,
            };
          }
        } catch {
          // Ignora certificado inválido
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

export async function extractElectronicSignature(buffer, extension) {
  const ext = String(extension || "").toLowerCase();
  if (ext === ".pdf") {
    return verifyPdfElectronicSignature(buffer);
  }
  if (ext === ".docx" || ext === ".xlsx") {
    return await verifyOoxmlElectronicSignature(buffer);
  }
  return null;
}

export async function inspectFileElectronicSignature(filePath) {
  const buffer = await fs.readFile(filePath);
  return await extractElectronicSignature(buffer, path.extname(filePath));
}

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
  const electronicSignature = await extractElectronicSignature(buffer, path.extname(filePath));
  const date = revisions.at(-1)?.data || electronicSignature?.signedAt || text.match(/\b(\d{2}\/\d{2}\/\d{4})\b/)?.[1] || new Date().toLocaleDateString('pt-BR');
  const revision = revisions.at(-1)?.rev || "0";

  return {
    id,
    title,
    category,
    icon: category === "Política" ? "ListChecks" : category === "Capacidade" ? "Gauge" : category === "Instrução de Trabalho" ? "Database" : category === "Registros" ? "ScrollText" : "FileText",
    rev: revision,
    date,
    approvedBy: electronicSignature ? electronicSignature.signerName : "Não identificado",
    needsReview: !electronicSignature,
    userApprovalStatus: electronicSignature ? "Aprovado" : "Pendente",
    electronicSignature,
    revisoes: revisions.length ? revisions : [{ rev: revision, data: date, motivo: "Importado do documento", itens: "" }],
    contentHtml: html,
    sourceFile,
    sourceHash: crypto.createHash("sha256").update(buffer).digest("hex"),
    updatedAt: new Date().toISOString(),
  };
}
