import fs from "node:fs/promises";
import path from "node:path";
import * as cheerio from "cheerio";
import { GoogleGenAI } from "@google/genai";

const DEFAULT_CHAT_MODEL = "gemini-3.5-flash-lite";
const FALLBACK_CHAT_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];
const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-001";
const EMBEDDING_DIM = 256;
const CHUNK_TARGET_CHARS = 2400;
const CHUNK_OVERLAP_CHARS = 250;
const MAX_NEW_EMBEDDINGS_PER_REQUEST = 60;

const PT_STOPWORDS = new Set([
  "a", "ao", "aos", "as", "com", "como", "da", "das", "de", "do", "dos", "e", "em",
  "entre", "era", "essa", "esse", "esta", "este", "foi", "ha", "isso", "isto", "ja",
  "mais", "mas", "na", "nas", "no", "nos", "o", "os", "ou", "para", "pela", "pelas",
  "pelo", "pelos", "por", "qual", "quais", "quando", "que", "quem", "se", "sem", "ser",
  "seu", "seus", "sobre", "sua", "suas", "sao", "um", "uma", "umas", "uns",
]);

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

export function tokenizeSearchText(value) {
  return normalizeText(value)
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !PT_STOPWORDS.has(token));
}

export function htmlToPlainBlocks(contentHtml) {
  if (!contentHtml) return [];
  const $ = cheerio.load(contentHtml);
  const blocks = [];

  $("tr").each((_, tr) => {
    const cells = $(tr)
      .find("th, td")
      .map((__, cell) => $(cell).text().replace(/\s+/g, " ").trim())
      .get()
      .filter(Boolean);
    if (cells.length) {
      $(tr).replaceWith(`<p>${cells.join(" | ")}</p>`);
    }
  });

  $("h1, h2, h3, h4, h5, h6, p, li").each((_, el) => {
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (text) blocks.push(text);
  });

  if (blocks.length === 0) {
    const fallback = $.text().replace(/\s+/g, " ").trim();
    if (fallback) blocks.push(fallback);
  }

  return blocks;
}

export function chunkDocument(doc) {
  const blocks = htmlToPlainBlocks(doc.contentHtml);
  const headerPrefix = `[Documento: ${doc.id} — ${doc.title} | Categoria: ${doc.category} | Rev: ${doc.rev}]`;

  if (blocks.length === 0) {
    return [{
      documentId: doc.id,
      chunkIndex: 0,
      text: `${headerPrefix}\n(Documento sem texto extraído)`,
      rawExcerpt: "(Documento sem texto extraído)",
    }];
  }

  const chunks = [];
  let buffer = "";

  const pushChunk = (content) => {
    const clean = content.trim();
    if (!clean) return;
    chunks.push({
      documentId: doc.id,
      chunkIndex: chunks.length,
      text: `${headerPrefix}\n${clean}`,
      rawExcerpt: clean,
    });
  };

  for (const block of blocks) {
    if (block.length > CHUNK_TARGET_CHARS) {
      if (buffer) {
        pushChunk(buffer);
        buffer = "";
      }
      let cursor = 0;
      while (cursor < block.length) {
        const slice = block.slice(cursor, cursor + CHUNK_TARGET_CHARS);
        pushChunk(slice);
        if (cursor + CHUNK_TARGET_CHARS >= block.length) break;
        cursor += CHUNK_TARGET_CHARS - CHUNK_OVERLAP_CHARS;
      }
      continue;
    }

    const candidate = buffer ? `${buffer}\n${block}` : block;
    if (candidate.length > CHUNK_TARGET_CHARS && buffer) {
      pushChunk(buffer);
      const tail = buffer.slice(-CHUNK_OVERLAP_CHARS);
      const overlapStart = tail.indexOf(" ");
      const cleanTail = overlapStart > 0 ? tail.slice(overlapStart + 1) : tail;
      buffer = cleanTail ? `${cleanTail}\n${block}` : block;
    } else {
      buffer = candidate;
    }
  }

  if (buffer) pushChunk(buffer);
  return chunks;
}

function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || vecA.length !== vecB.length || vecA.length === 0) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i++) {
    dot += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

export function computeLexicalScore(query, doc, chunkText) {
  const queryTokens = tokenizeSearchText(query);
  if (queryTokens.length === 0) return 0;

  const normalizedQuery = normalizeText(query);
  const normalizedDocId = normalizeText(doc.id);
  const normalizedTitle = normalizeText(doc.title);
  const normalizedChunk = normalizeText(chunkText);

  let score = 0;

  // Boost forte quando o usuário menciona explicitamente o código ou título do documento
  if (normalizedDocId.length >= 3 && normalizedQuery.includes(normalizedDocId)) {
    score += 4.5;
  }
  if (normalizedTitle.length >= 5 && normalizedQuery.includes(normalizedTitle)) {
    score += 4.0;
  }

  const chunkTokens = tokenizeSearchText(chunkText);
  if (chunkTokens.length === 0) return score;

  const freqMap = new Map();
  for (const t of chunkTokens) {
    freqMap.set(t, (freqMap.get(t) || 0) + 1);
  }

  let matchedUnique = 0;
  for (const qToken of new Set(queryTokens)) {
    const tf = freqMap.get(qToken) || 0;
    if (tf > 0) {
      matchedUnique += 1;
      // Saturação estilo BM25
      score += (tf * 2.2) / (tf + 1.2);
    } else if (qToken.length >= 4 && normalizedChunk.includes(qToken)) {
      matchedUnique += 0.6;
      score += 0.65;
    }
  }

  const coverage = matchedUnique / new Set(queryTokens).size;
  return score + coverage * 2.0;
}

let memoryIndexCache = null;

async function loadEmbeddingCache(cacheFilePath) {
  if (memoryIndexCache) return memoryIndexCache;
  try {
    const raw = await fs.readFile(cacheFilePath, "utf8");
    const parsed = JSON.parse(raw);
    memoryIndexCache = parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    memoryIndexCache = {};
  }
  return memoryIndexCache;
}

async function saveEmbeddingCache(cacheFilePath, cacheObj) {
  await fs.mkdir(path.dirname(cacheFilePath), { recursive: true });
  await fs.writeFile(cacheFilePath, JSON.stringify(cacheObj));
}

async function ensureDocumentEmbeddings(ai, documents, cacheFilePath, embeddingModel) {
  const cache = await loadEmbeddingCache(cacheFilePath);
  let dirty = false;
  let embeddedThisTurn = 0;

  try {
    for (const doc of documents) {
      const cacheKey = `${doc.id}:${doc.sourceHash}:${embeddingModel}`;
      if (Array.isArray(cache[cacheKey]) && cache[cacheKey].length > 0) continue;

      const chunks = chunkDocument(doc);
      if (embeddedThisTurn > 0 && embeddedThisTurn + chunks.length > MAX_NEW_EMBEDDINGS_PER_REQUEST) {
        // Preserva cota Free Tier (100 req/min), indexando incrementalmente sem estourar 429
        break;
      }

      const vectors = [];
      const batchSize = 40;

      for (let i = 0; i < chunks.length; i += batchSize) {
        const batch = chunks.slice(i, i + batchSize);
        const response = await ai.models.embedContent({
          model: embeddingModel,
          contents: batch.map((c) => c.text),
          config: { outputDimensionality: EMBEDDING_DIM },
        });
        const embeddings = response.embeddings || [];
        for (let j = 0; j < batch.length; j++) {
          vectors.push(embeddings[j]?.values || []);
        }
        embeddedThisTurn += batch.length;
      }

      cache[cacheKey] = chunks.map((chunk, idx) => ({
        chunkIndex: chunk.chunkIndex,
        text: chunk.text,
        rawExcerpt: chunk.rawExcerpt,
        vector: vectors[idx] || [],
      }));
      dirty = true;
    }
  } finally {
    if (dirty) {
      const validPrefixes = new Set(documents.map((d) => `${d.id}:${d.sourceHash}:${embeddingModel}`));
      for (const key of Object.keys(cache)) {
        const docId = key.split(":")[0];
        const stillPresentWithDifferentHash = documents.some((d) => d.id === docId) && !validPrefixes.has(key);
        if (stillPresentWithDifferentHash) delete cache[key];
      }
      await saveEmbeddingCache(cacheFilePath, cache).catch((err) => {
        console.warn("Aviso: não foi possível persistir cache de embeddings:", err.message);
      });
    }
  }

  return cache;
}

export function getAssistantStatus() {
  const apiKey = globalThis.process?.env?.GEMINI_API_KEY?.trim();
  return {
    configured: Boolean(apiKey),
    model: globalThis.process?.env?.GEMINI_MODEL?.trim() || DEFAULT_CHAT_MODEL,
  };
}

export async function askAssistant({
  question,
  history = [],
  allowedDocuments = [],
  selectedDocumentIds = null,
  dataDir,
}) {
  const apiKey = globalThis.process?.env?.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const err = new Error("A chave GEMINI_API_KEY não está configurada no servidor (.env).");
    err.status = 503;
    throw err;
  }

  const trimmedQuestion = String(question || "").trim();
  if (!trimmedQuestion) {
    const err = new Error("Digite uma pergunta para consultar os documentos.");
    err.status = 400;
    throw err;
  }
  if (trimmedQuestion.length > 2000) {
    const err = new Error("A pergunta não pode exceder 2000 caracteres.");
    err.status = 400;
    throw err;
  }

  // Filtragem estrita de segurança: interseção entre documentos permitidos ao usuário e fontes selecionadas
  let scopedDocs = allowedDocuments;
  if (Array.isArray(selectedDocumentIds) && selectedDocumentIds.length > 0) {
    const selectedSet = new Set(selectedDocumentIds.map(String));
    scopedDocs = allowedDocuments.filter((doc) => selectedSet.has(doc.id));
  }

  if (scopedDocs.length === 0) {
    return {
      answer: "Nenhum documento disponível ou selecionado para consulta com o seu perfil de acesso.",
      citations: [],
    };
  }

  const ai = new GoogleGenAI({ apiKey });
  const chatModel = globalThis.process?.env?.GEMINI_MODEL?.trim() || DEFAULT_CHAT_MODEL;
  const embeddingModel = globalThis.process?.env?.GEMINI_EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL;
  const cacheFilePath = path.join(dataDir, "assistant-embeddings.json");

  const docsById = new Map(scopedDocs.map((d) => [d.id, d]));
  let candidateEntries = [];

  try {
    const cache = await ensureDocumentEmbeddings(ai, scopedDocs, cacheFilePath, embeddingModel);
    const queryEmbRes = await ai.models.embedContent({
      model: embeddingModel,
      contents: [trimmedQuestion],
      config: { outputDimensionality: EMBEDDING_DIM },
    });
    const queryVector = queryEmbRes.embeddings?.[0]?.values || [];

    for (const doc of scopedDocs) {
      const cacheKey = `${doc.id}:${doc.sourceHash}:${embeddingModel}`;
      const docChunks = cache[cacheKey] || chunkDocument(doc);
      for (const ch of docChunks) {
        const semantic = queryVector.length && ch.vector?.length
          ? Math.max(0, cosineSimilarity(queryVector, ch.vector))
          : 0;
        const lexical = computeLexicalScore(trimmedQuestion, doc, ch.text);
        const combinedScore = semantic * 8.0 + lexical;
        candidateEntries.push({
          doc,
          chunkIndex: ch.chunkIndex,
          text: ch.text,
          rawExcerpt: ch.rawExcerpt,
          score: combinedScore,
        });
      }
    }
  } catch (embedError) {
    console.warn("Fallback para busca lexical no Assistente SGI:", embedError.message);
    for (const doc of scopedDocs) {
      for (const ch of chunkDocument(doc)) {
        candidateEntries.push({
          doc,
          chunkIndex: ch.chunkIndex,
          text: ch.text,
          rawExcerpt: ch.rawExcerpt,
          score: computeLexicalScore(trimmedQuestion, doc, ch.text),
        });
      }
    }
  }

  candidateEntries.sort((a, b) => b.score - a.score);

  // Seleciona os melhores trechos garantindo cobertura quando poucas fontes foram marcadas
  const maxChunks = 12;
  const topChunks = [];
  const usedKeys = new Set();

  if (scopedDocs.length <= 4) {
    for (const doc of scopedDocs) {
      const bestForDoc = candidateEntries.find((entry) => entry.doc.id === doc.id);
      if (bestForDoc) {
        const key = `${bestForDoc.doc.id}#${bestForDoc.chunkIndex}`;
        usedKeys.add(key);
        topChunks.push(bestForDoc);
      }
    }
  }

  for (const entry of candidateEntries) {
    if (topChunks.length >= maxChunks) break;
    const key = `${entry.doc.id}#${entry.chunkIndex}`;
    if (usedKeys.has(key)) continue;
    usedKeys.add(key);
    topChunks.push(entry);
  }

  const contextContextBlock = topChunks
    .map(
      (item, idx) =>
        `--- FONTE ${idx + 1} | ID: [${item.doc.id}] | Título: ${item.doc.title} | Categoria: ${item.doc.category} | Revisão: ${item.doc.rev} | Data: ${item.doc.date} | Aprovado por: ${item.doc.approvedBy} ---\n${item.rawExcerpt}`
    )
    .join("\n\n");

  const catalogSummary = scopedDocs
    .map((d) => `- [${d.id}] ${d.title} (${d.category}, Rev ${d.rev}, Status aprovação: ${d.approvedBy !== "Não identificado" ? `Aprovado por ${d.approvedBy}` : "Pendente"})`)
    .join("\n");

  const systemInstruction = [
    "Você é o Assistente Oficial do SGI (Sistema de Gestão Integrado — ISO/IEC 27001 e ISO/IEC 20000-1) do Grupo Interjato, operando no estilo NotebookLM.",
    "REGRAS OBRIGATÓRIAS:",
    "1. Responda EXCLUSIVAMENTE com base nas FONTES DO SGI fornecidas abaixo e no índice de documentos autorizados. Nunca invente procedimentos, prazos, SLAs ou responsáveis que não estejam explícitos nos trechos.",
    "2. Sempre cite no corpo da resposta os documentos utilizados entre colchetes usando exatamente o ID da fonte, por exemplo: [IT 01], [PG 19], [Catalogo de Serviços].",
    "3. Se a informação solicitada não constar nos documentos fornecidos, diga claramente que não há menção nos documentos consultados do SGI.",
    "4. Responda sempre em português claro, objetivo e bem estruturado (use tópicos ou negrito quando facilitar a leitura).",
  ].join("\n");

  const sanitizedHistory = (Array.isArray(history) ? history : [])
    .slice(-6)
    .filter((msg) => msg && (msg.role === "user" || msg.role === "model") && typeof msg.text === "string" && msg.text.trim())
    .map((msg) => ({
      role: msg.role,
      parts: [{ text: msg.text.trim().slice(0, 3000) }],
    }));

  const userPrompt = [
    `ÍNDICE DE DOCUMENTOS DISPONÍVEIS NESTA CONSULTA (${scopedDocs.length}):`,
    catalogSummary,
    "",
    "TRECHOS RECUPERADOS DOS DOCUMENTOS:",
    contextContextBlock,
    "",
    `PERGUNTA DO USUÁRIO: ${trimmedQuestion}`,
  ].join("\n");

  const candidateModels = [
    chatModel,
    ...FALLBACK_CHAT_MODELS.filter((m) => m !== chatModel),
  ];

  let response = null;
  let lastModelError = null;
  for (const modelName of candidateModels) {
    try {
      response = await ai.models.generateContent({
        model: modelName,
        contents: [
          ...sanitizedHistory,
          { role: "user", parts: [{ text: userPrompt }] },
        ],
        config: {
          systemInstruction,
          temperature: 0.15,
        },
      });
      break;
    } catch (modelErr) {
      lastModelError = modelErr;
      const msg = String(modelErr?.message || "");
      const isRetryableOrDeprecated = /404|503|429|UNAVAILABLE|NOT_FOUND|RESOURCE_EXHAUSTED/i.test(msg);
      if (!isRetryableOrDeprecated) break;
    }
  }

  if (!response) {
    const rawMsg = String(lastModelError?.message || "");
    const friendly = new Error(
      /429|RESOURCE_EXHAUSTED/i.test(rawMsg)
        ? "Limite temporário de requisições da API do Gemini atingido. Aguarde alguns segundos e tente novamente."
        : /503|UNAVAILABLE/i.test(rawMsg)
          ? "O serviço do Gemini está com alta demanda no momento. Tente novamente em alguns segundos."
          : /API_KEY_INVALID|401|403/i.test(rawMsg)
            ? "A chave GEMINI_API_KEY configurada é inválida ou sem permissão."
            : "Não foi possível obter resposta do modelo Gemini no momento."
    );
    friendly.status = 502;
    throw friendly;
  }

  const answer = (response.text || "").trim() || "Não foi possível gerar uma resposta a partir dos documentos selecionados.";

  // Extrai citações mencionadas explicitamente na resposta [DOC_ID] + principais fontes utilizadas
  const citedDocsMap = new Map();
  for (const [docId, doc] of docsById.entries()) {
    const escapedId = docId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\[${escapedId}\\]`, "i").test(answer) || answer.toLowerCase().includes(docId.toLowerCase())) {
      const bestChunk = topChunks.find((c) => c.doc.id === docId);
      citedDocsMap.set(docId, {
        id: doc.id,
        title: doc.title,
        category: doc.category,
        rev: doc.rev,
        date: doc.date,
        excerpt: bestChunk ? bestChunk.rawExcerpt.slice(0, 240) : "",
      });
    }
  }

  if (citedDocsMap.size === 0) {
    for (const chunk of topChunks.slice(0, 3)) {
      if (!citedDocsMap.has(chunk.doc.id)) {
        citedDocsMap.set(chunk.doc.id, {
          id: chunk.doc.id,
          title: chunk.doc.title,
          category: chunk.doc.category,
          rev: chunk.doc.rev,
          date: chunk.doc.date,
          excerpt: chunk.rawExcerpt.slice(0, 240),
        });
      }
    }
  }

  return {
    answer,
    citations: Array.from(citedDocsMap.values()),
    scopedCount: scopedDocs.length,
  };
}
