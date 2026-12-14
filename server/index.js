import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import chokidar from "chokidar";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import cookieParser from "cookie-parser";
import { PrismaClient } from "@prisma/client";
import { body, validationResult } from "express-validator";
import { importDocument, extractDocumentId, computeFileHash, resolveUploadTarget, inspectFileElectronicSignature } from "./importer.js";
import { askAssistant, getAssistantStatus } from "./assistant.js";
import { login, logout, verifyToken, setAuthCookie, getUsers, getUserById, updateOwnProfile, addUser, updateUser, deleteUser, mfaSetup, mfaVerifyAndEnable, mfaDisable, ensureDefaultUsers, registerActiveDirectoryUser, activeDirectoryOptions } from "./auth.js";

const prisma = new PrismaClient();


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const documentsRoot = path.join(root, "documents");
const port = Number(globalThis.process?.env?.PORT || 3001);
const pendingDocumentAccess = new Map();
const execFileAsync = promisify(execFile);
const spreadsheetPreviewRoot = path.join(os.tmpdir(), "interjato-document-previews");

function formatAuditDate(date = new Date()) {
  if (typeof date === "string") {
    const match = date.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}):(\d{2}))?$/);
    if (match) {
      return `${match[1]}/${match[2]}/${match[3]} ${match[4] || "00"}:${match[5] || "00"}:${match[6] || "00"}`;
    }
  }
  const value = date instanceof Date ? date : new Date(date);
  const pad = (part) => String(part).padStart(2, "0");
  return `${pad(value.getDate())}/${pad(value.getMonth() + 1)}/${value.getFullYear()} ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`;
}

async function appendAuditLog({ key, type, documentId, documentName, actor, date, status, details }) {
  try {
    await prisma.auditLog.upsert({
      where: { key },
      update: {
        type,
        documentId: documentId || "",
        documentName: documentName || "",
        actor: actor || "",
        date: formatAuditDate(date),
        status: status || "",
        details: details || "",
      },
      create: {
        key,
        type,
        documentId: documentId || "",
        documentName: documentName || "",
        actor: actor || "",
        date: formatAuditDate(date),
        status: status || "",
        details: details || "",
        createdAt: new Date(),
      }
    });
  } catch (error) {
    console.error("Erro ao registrar log de auditoria no banco:", error.message);
  }
}

async function rebuildCatalog() {
  const previousDocuments = await prisma.document.findMany();
  const existingEsigRows = await prisma.auditLog.findMany({
    where: { key: { startsWith: "esig|" } },
    select: { key: true },
  });
  const processedEsigHashes = new Set(
    existingEsigRows.map((row) => {
      const parts = row.key.split("|");
      return `${parts[1]}|${parts.at(-1)}`;
    })
  );
  const files = await collectFiles(documentsRoot);
  const activeIds = [];

  for (const filePath of files) {
    try {
      const candidateId = extractDocumentId(filePath);
      const previous = previousDocuments.find((item) => item.id === candidateId);
      const fileHash = await computeFileHash(filePath);
      const relativeSource = path.relative(documentsRoot, filePath);
      const accessOverride = pendingDocumentAccess.get(candidateId);

      if (previous && previous.sourceHash === fileHash && previous.sourceFile === relativeSource) {
        if (accessOverride) {
          await prisma.$transaction((transaction) => applyDocumentAccess(transaction, candidateId, accessOverride));
          pendingDocumentAccess.delete(candidateId);
        }
        const esigMarker = `${previous.id}|${fileHash}`;
        if (
          !processedEsigHashes.has(esigMarker)
          && (previous.needsReview || previous.approvedBy === "Não identificado")
          && previous.userApprovalStatus !== "Desaprovado"
        ) {
          const sig = await inspectFileElectronicSignature(filePath);
          if (sig) {
            await prisma.document.update({
              where: { id: previous.id },
              data: {
                needsReview: false,
                approvedBy: sig.signerName,
                approverRole: null,
                userApprovalStatus: "Aprovado",
              },
            });
            await appendAuditLog({
              key: `esig|${previous.id}|${previous.rev || "0"}|${fileHash}`,
              type: "Aprovação",
              documentId: previous.id,
              documentName: previous.title,
              actor: sig.signerName,
              date: sig.signedAt || new Date(),
              status: "Aprovado",
              details: `Revisão e aprovação reconhecidas via assinatura eletrônica (${sig.provider}) — ${sig.signerName}`,
            });
            processedEsigHashes.add(esigMarker);
          }
        }
        activeIds.push(previous.id);
        continue;
      }

      const document = await importDocument(filePath, documentsRoot);
      if (document) {
        activeIds.push(document.id);
        const changed = !previous || previous.sourceHash !== document.sourceHash;
        const requestedAccess = pendingDocumentAccess.get(document.id);
        const sig = document.electronicSignature;

        const dbDocData = {
          title: document.title,
          category: document.category,
          icon: document.icon,
          rev: previous && !changed ? previous.rev : document.rev,
          date: previous && !changed ? previous.date : document.date,
          approvedBy: previous && !changed
            ? previous.approvedBy
            : (sig ? sig.signerName : "Não identificado"),
          approverRole: previous && !changed ? previous.approverRole : null,
          needsReview: previous && !changed
            ? previous.needsReview
            : !sig,
          userApprovalStatus: previous && !changed
            ? previous.userApprovalStatus
            : (sig ? "Aprovado" : "Pendente"),
          auditorViewedAt: previous && !changed ? previous.auditorViewedAt : null,
          auditViewedBy: previous && !changed ? previous.auditViewedBy : null,
          contentHtml: document.contentHtml || "",
          sourceFile: document.sourceFile || "",
          sourceHash: document.sourceHash || "",
          accessMode: requestedAccess?.accessMode || previous?.accessMode || 'all',
        };

        const upserted = await prisma.$transaction(async (transaction) => {
          const savedDocument = await transaction.document.upsert({
            where: { id: document.id },
            update: dbDocData,
            create: {
              id: document.id,
              ...dbDocData,
            }
          });
          if (requestedAccess) {
            await applyDocumentAccess(transaction, document.id, requestedAccess);
          }
          return savedDocument;
        });
        if (requestedAccess) pendingDocumentAccess.delete(document.id);

        const actor = upserted.approvedBy !== "Não identificado" ? upserted.approvedBy : "Sistema";
        for (const revision of document.revisoes || []) {
          await appendAuditLog({
            key: `revision|${document.id}|${revision.rev}|${revision.data}|${revision.motivo}`,
            type: "Revisão",
            documentId: document.id,
            documentName: document.title,
            actor: revision.motivo.match(/Aprovado por (.+)$/i)?.[1] || actor,
            date: revision.data,
            status: revision.motivo.match(/Aprovado por/i) ? "Aprovado" : "Revisão registrada",
            details: revision.motivo,
          });
        }

        if (changed) {
          await appendAuditLog({
            key: `change|${document.id}|${document.sourceHash}`,
            type: "Alteração",
            documentId: document.id,
            documentName: document.title,
            actor: "Sistema",
            date: new Date(),
            status: sig ? "Aprovado" : "Pendente de revisão",
            details: previous ? "Arquivo substituído ou modificado" : "Arquivo inserido",
          });
          if (sig) {
            await appendAuditLog({
              key: `esig|${document.id}|${dbDocData.rev || "0"}|${document.sourceHash}`,
              type: "Aprovação",
              documentId: document.id,
              documentName: document.title,
              actor: sig.signerName,
              date: sig.signedAt || new Date(),
              status: "Aprovado",
              details: `Revisão e aprovação reconhecidas via assinatura eletrônica (${sig.provider}) — ${sig.signerName}`,
            });
          }
        }
      }
    } catch (error) {
      console.error(`Falha ao importar ${filePath}:`, error);
    }
  }

  // Deletar documentos do banco de dados que foram fisicamente excluídos da pasta documents (ISO 27001 conformidade)
  const deletedDocs = previousDocuments.filter(p => !activeIds.includes(p.id));
  for (const doc of deletedDocs) {
    await prisma.document.delete({ where: { id: doc.id } });
    await appendAuditLog({
      key: `delete|${doc.id}|${new Date().getTime()}`,
      type: "Exclusão",
      documentId: doc.id,
      documentName: doc.title,
      actor: "Sistema",
      date: new Date(),
      status: "Excluído",
      details: "Arquivo removido do diretório físico de documentos",
    });
  }

  console.log(`Catálogo atualizado via SQLite: ${activeIds.length} documento(s) ativos.`);
}

let catalogRebuildPromise = Promise.resolve();
let catalogRebuildTimer;

function queueCatalogRebuild() {
  catalogRebuildPromise = catalogRebuildPromise
    .catch(() => undefined)
    .then(() => rebuildCatalog())
    .catch((error) => console.error("Falha ao atualizar o catálogo documental:", error.message));

  return catalogRebuildPromise;
}

function scheduleCatalogRebuild() {
  clearTimeout(catalogRebuildTimer);
  catalogRebuildTimer = setTimeout(queueCatalogRebuild, 1000);
}

async function collectFiles(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await collectFiles(entryPath));
    else if (/\.(pdf|docx|xlsx)$/i.test(entry.name)) files.push(entryPath);
  }

  return files;
}

await fs.mkdir(documentsRoot, { recursive: true });
await fs.mkdir(path.join(documentsRoot, "Outros"), { recursive: true });
await ensureDefaultUsers();
await rebuildCatalog();

const app = express();

// Configurar trust proxy se estiver atrás de Nginx/reverse proxy
const trustProxyEnv = globalThis.process?.env?.TRUST_PROXY;
if (trustProxyEnv === 'true') {
  app.set('trust proxy', 1);
} else if (trustProxyEnv && !Number.isNaN(Number(trustProxyEnv)) && Number(trustProxyEnv) > 0) {
  app.set('trust proxy', Number(trustProxyEnv));
}

// Proteger cabeçalhos HTTP (MIME-sniffing, Clickjacking, HSTS, etc.)
app.use(helmet({
  contentSecurityPolicy: false, // Necessário para iframes PDF locais funcionarem sem bloqueios de política estrita
}));

// Proteção contra ataques de negação de serviço (DoS) limitando tamanho do payload de entrada
app.use(express.json({ limit: "50kb" }));
app.use(cookieParser());

// Middleware de proteção CSRF baseado na verificação exata do Origin
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const origin = req.get('Origin');
    if (origin) {
      const host = req.get('Host');
      const extraOrigins = (globalThis.process?.env?.ALLOWED_ORIGINS || '')
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

      const allowedOrigins = new Set([
        ...(host ? [`http://${host}`, `https://${host}`] : []),
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
        'http://localhost:5173',
        'http://127.0.0.1:5173',
        'http://localhost:5174',
        'http://127.0.0.1:5174',
        ...extraOrigins,
      ]);

      try {
        const parsedOrigin = new URL(origin).origin;
        const isLocalDevelopmentOrigin = globalThis.process?.env?.NODE_ENV !== 'production'
          && /^https?:\/\/(localhost|127\.0\.0\.1):\d+$/.test(parsedOrigin);
        if (!allowedOrigins.has(parsedOrigin) && !isLocalDevelopmentOrigin) {
          console.warn('[CSRF] Origem rejeitada pelo backend:', {
            origin: parsedOrigin,
            host,
            nodeEnv: globalThis.process?.env?.NODE_ENV || 'não definido',
          });
          return res.status(403).json({ message: 'Acesso negado: CSRF - Origem inválida.' });
        }
      } catch {
        return res.status(403).json({ message: 'Acesso negado: CSRF - Origem malformada.' });
      }
    }
  }
  next();
});

// Rate Limiter para ações sensíveis (alteração de senha / MFA)
const sensitiveActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: { message: "Muitas tentativas em sequência. Aguarde alguns minutos e tente novamente." },
  standardHeaders: true,
  legacyHeaders: false,
});


// Rate Limiter para o endpoint de login (proteção contra força bruta em conformidade com a ISO 27001)
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutos
  max: 15, // máximo de 15 tentativas
  message: { message: "Muitas tentativas de login a partir deste IP. Tente novamente em 15 minutos." },
  standardHeaders: true,
  legacyHeaders: false,
});

const validateRequest = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ errors: errors.array() });
  }
  next();
};

const addUserValidationRules = [
  body('name').trim().notEmpty().withMessage('O nome é obrigatório.'),
  body('username').trim().isLength({ min: 3 }).withMessage('O nome de usuário deve ter no mínimo 3 caracteres.'),
  body('password').notEmpty().withMessage('A senha é obrigatória.'),
  body('role').isIn(['user', 'admin', 'auditor', 'operador', 'leitor']).withMessage('A função fornecida é inválida.'),
];

const updateUserValidationRules = [
  body('name').optional().trim().notEmpty().withMessage('O nome não pode ser vazio.'),
  body('username').optional().trim().isLength({ min: 3 }).withMessage('O nome de usuário deve ter no mínimo 3 caracteres.'),
  body('role').optional().isIn(['user', 'admin', 'auditor', 'operador', 'leitor']).withMessage('A função fornecida é inválida.'),
];

app.get('/api/auth/options', (_req, res) => res.json(activeDirectoryOptions()));
app.post('/api/login', loginLimiter, login);
app.post('/api/register/active-directory', loginLimiter, async (req, res) => {
  const result = await registerActiveDirectoryUser(req.body || {});
  if (result.error) return res.status(result.status).json({ message: result.error });
  setAuthCookie(res, result.token);
  return res.status(201).json({ user: result.user });
});
app.post("/api/logout", logout);

app.get("/api/profile", verifyToken, async (req, res) => {
  const user = await getUserById(req.user.userId);
  if (!user) return res.status(404).json({ message: "Usuário não encontrado." });
  res.json(user);
});

app.patch("/api/profile", verifyToken, sensitiveActionLimiter, async (req, res) => {
  try {
    const result = await updateOwnProfile(req.user.userId, req.body);
    if (result.error) {
      return res.status(result.status).json({ message: result.error });
    }
    setAuthCookie(res, result.token);
    res.json({ user: result.user });
  } catch (error) {
    console.error(`Erro interno na atualização do perfil para userId ${req.user.userId}:`, error);
    res.status(500).json({ message: 'Ocorreu um erro interno no servidor.' });
  }
});

// Rotas para Gerenciamento de MFA
app.post("/api/profile/mfa/setup", verifyToken, async (req, res) => {
  try {
    const result = await mfaSetup(req.user.userId);
    if (result.error) return res.status(result.status).json({ message: result.error });
    res.json(result);
  } catch {
    res.status(500).json({ message: "Erro ao iniciar configuração do MFA." });
  }
});

app.post("/api/profile/mfa/verify", verifyToken, sensitiveActionLimiter, async (req, res) => {
  try {
    const result = await mfaVerifyAndEnable(req.user.userId, req.body);
    if (result.error) return res.status(result.status).json({ message: result.error });
    res.json(result);
  } catch {
    res.status(500).json({ message: "Erro ao verificar código MFA." });
  }
});

app.post("/api/profile/mfa/disable", verifyToken, sensitiveActionLimiter, async (req, res) => {
  try {
    const result = await mfaDisable(req.user.userId, req.body);
    if (result.error) return res.status(result.status).json({ message: result.error });
    res.json(result);
  } catch {
    res.status(500).json({ message: "Erro ao desativar MFA." });
  }
});

async function getDocumentRevisions(documentId) {
  const revs = await prisma.auditLog.findMany({
    where: { documentId, type: { in: ["Revisão", "Aprovação"] } },
    orderBy: { createdAt: 'asc' },
  });
  return revs.map(r => {
    const parts = r.key.split('|');
    let revVal = parts[2] || "0";
    if (r.key.startsWith('doc-approve|') || revVal.length > 4) {
      revVal = "-";
    }
    return {
      rev: revVal,
      data: r.date.split(' ')[0],
      motivo: r.details,
      itens: "",
    };
  });
}

async function formatDocumentsWithRevisions(docs, { includeAccessMetadata = false } = {}) {
  const documentIds = docs.map((doc) => doc.id);
  const allRevs = await prisma.auditLog.findMany({
    where: { type: { in: ["Revisão", "Aprovação"] }, documentId: { in: documentIds } },
    orderBy: { createdAt: 'asc' },
  });

  const revsByDoc = new Map();
  for (const r of allRevs) {
    if (!revsByDoc.has(r.documentId)) revsByDoc.set(r.documentId, []);
    const parts = r.key.split('|');
    let revVal = parts[2] || "0";
    if (r.key.startsWith('doc-approve|') || revVal.length > 4) {
      revVal = "-";
    }
    revsByDoc.get(r.documentId).push({
      rev: revVal,
      data: r.date.split(' ')[0],
      motivo: r.details,
      itens: "",
    });
  }

  return docs
    .map((doc) => {
      const { accessGroups = [], accessMode, ...safeDocument } = doc;
      return {
        ...safeDocument,
        ...(includeAccessMetadata ? {
          accessMode,
          accessGroupIds: accessGroups.map((membership) => membership.groupId),
        } : {}),
        revisoes: revsByDoc.get(doc.id) || [],
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function documentAccessWhere(user) {
  if (user.role === 'admin') return {};
  const memberships = await prisma.userAccessGroup.findMany({
    where: { userId: user.userId },
    select: { groupId: true },
  });
  const groupIds = memberships.map(({ groupId }) => groupId);
  return {
    OR: [
      { accessMode: 'all' },
      { accessMode: 'groups', accessGroups: { some: { groupId: { in: groupIds } } } },
    ],
  };
}

async function findDocumentForUser(documentId, user) {
  const accessWhere = await documentAccessWhere(user);
  return prisma.document.findFirst({ where: { id: documentId, ...accessWhere } });
}

async function findDocumentsForUser(user, extraWhere = {}) {
  const accessWhere = await documentAccessWhere(user);
  return prisma.document.findMany({
    where: { ...extraWhere, ...accessWhere },
    include: { accessGroups: { select: { groupId: true } } },
  });
}

async function canAccessDocument(user, documentId) {
  return Boolean(await findDocumentForUser(documentId, user));
}

async function normalizeDocumentAccess(accessMode, groupIds) {
  if (!['all', 'groups'].includes(accessMode)) {
    throw new Error('A política de acesso é inválida.');
  }
  if (!Array.isArray(groupIds) || groupIds.some((id) => !Number.isInteger(Number(id)) || Number(id) < 1)) {
    throw new Error('Selecione grupos de acesso válidos.');
  }
  const normalizedGroupIds = [...new Set(groupIds.map(Number))];
  if (accessMode === 'groups' && normalizedGroupIds.length === 0) {
    throw new Error('Selecione ao menos um grupo ou altere o acesso para todos os usuários.');
  }
  if (normalizedGroupIds.length) {
    const count = await prisma.accessGroup.count({ where: { id: { in: normalizedGroupIds } } });
    if (count !== normalizedGroupIds.length) throw new Error('Um ou mais grupos selecionados não existem.');
  }
  return { accessMode, groupIds: normalizedGroupIds };
}

async function applyDocumentAccess(transaction, documentId, { accessMode, groupIds }) {
    await transaction.document.update({ where: { id: documentId }, data: { accessMode } });
    await transaction.documentAccessGroup.deleteMany({ where: { documentId } });
    if (accessMode === 'groups') {
      await transaction.documentAccessGroup.createMany({
        data: groupIds.map((groupId) => ({ documentId, groupId })),
      });
    }
}

async function saveDocumentAccess(documentId, accessMode, groupIds) {
  const access = await normalizeDocumentAccess(accessMode, groupIds);
  await prisma.$transaction((transaction) => applyDocumentAccess(transaction, documentId, access));
}

async function syncDocumentNonConformityStatus(documentId) {
  const doc = await prisma.document.findUnique({ where: { id: documentId } });
  if (!doc) return;

  const ncs = await prisma.nonConformity.findMany({ where: { documentId } });
  const hasOpenNc = ncs.some((nc) => nc.status !== "Aprovada");

  if (hasOpenNc) {
    await prisma.document.update({
      where: { id: documentId },
      data: {
        hasNonConformity: true,
        nonConformityResolvedAt: null,
      },
    });
  } else {
    await prisma.document.update({
      where: { id: documentId },
      data: {
        hasNonConformity: false,
        nonConformityResolvedAt: ncs.length > 0 ? formatAuditDate(new Date()) : null,
      },
    });
  }
}

app.get("/api/documents", verifyToken, async (request, response) => {
  try {
    const docs = await findDocumentsForUser(request.user);
    response.json(await formatDocumentsWithRevisions(docs, { includeAccessMetadata: request.user.role === 'admin' }));
  } catch {
    response.status(500).json({ message: "Erro ao carregar catálogo documental." });
  }
});

app.get('/api/dashboard/reader-stats', verifyToken, async (_request, response) => {
  try {
    const configuredExpectedCount = Number(process.env.RADIUS_EXPECTED_READER_COUNT ?? 95);
    const expectedCount = Number.isInteger(configuredExpectedCount) && configuredExpectedCount >= 0
      ? configuredExpectedCount
      : 95;
    const registeredCount = await prisma.user.count({
      where: { role: 'leitor', authProvider: 'radius' },
    });
    response.json({ registeredCount, expectedCount });
  } catch {
    response.status(500).json({ message: 'Erro ao carregar a contagem de leitores AD/RADIUS.' });
  }
});

app.get("/api/audit-log", verifyToken, async (request, response) => {
  if (request.user.role === 'leitor') return response.sendStatus(403);
  try {
    const visibleDocuments = await prisma.document.findMany({
      where: await documentAccessWhere(request.user),
      select: { id: true },
    });
    const logs = await prisma.auditLog.findMany({
      where: { documentId: { in: visibleDocuments.map(({ id }) => id) } },
      orderBy: { createdAt: 'desc' }
    });
    response.json(logs);
  } catch {
    response.status(500).json({ message: "Erro ao carregar logs de auditoria." });
  }
});

app.get("/api/documents/:id/file", verifyToken, async (request, response) => {
  try {
    const document = await findDocumentForUser(request.params.id, request.user);
    if (!document?.sourceFile) return response.status(404).json({ message: "Arquivo não encontrado." });

    const filePath = path.resolve(documentsRoot, document.sourceFile);
    if (!filePath.startsWith(`${documentsRoot}${path.sep}`)) {
      return response.status(400).json({ message: "Caminho de arquivo inválido." });
    }

    return response.sendFile(filePath);
  } catch {
    response.status(500).json({ message: "Erro ao carregar arquivo." });
  }
});

app.get("/api/documents/:id/preview", verifyToken, async (request, response) => {
  let workDirectory;
  try {
    const document = await findDocumentForUser(request.params.id, request.user);
    if (!document?.sourceFile || !/\.(xlsx|docx)$/i.test(document.sourceFile)) {
      return response.status(404).json({ message: "Prévia do documento não encontrada." });
    }

    const sourcePath = path.resolve(documentsRoot, document.sourceFile);
    if (!sourcePath.startsWith(`${documentsRoot}${path.sep}`)) {
      return response.status(400).json({ message: "Caminho de arquivo inválido." });
    }

    const sourceHash = document.sourceHash || await computeFileHash(sourcePath);
    const previewPath = path.join(spreadsheetPreviewRoot, `${sourceHash}.pdf`);
    await fs.mkdir(spreadsheetPreviewRoot, { recursive: true });
    try {
      await fs.access(previewPath);
    } catch {
      workDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "interjato-office-preview-"));
      const profilePath = path.join(workDirectory, "lo-profile");
      const outputPath = path.join(workDirectory, `${path.basename(sourcePath, path.extname(sourcePath))}.pdf`);
      await fs.mkdir(profilePath);
      await execFileAsync("libreoffice", [
        `-env:UserInstallation=${pathToFileURL(profilePath).href}`,
        "--headless", "--convert-to", "pdf", "--outdir", workDirectory, sourcePath,
      ], { timeout: 60000, maxBuffer: 2 * 1024 * 1024 });
      const outputStats = await fs.stat(outputPath);
      if (!outputStats.size) throw new Error("A conversão não gerou um PDF válido.");
      await fs.copyFile(outputPath, previewPath);
    }

    response.type("application/pdf");
    return response.sendFile(previewPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return response.status(503).json({ message: "A prévia de XLSX/DOCX requer o LibreOffice instalado no servidor." });
    }
    console.error("Falha ao gerar prévia PDF do documento:", error);
    return response.status(500).json({ message: "Não foi possível gerar a prévia PDF do documento." });
  } finally {
    if (workDirectory) await fs.rm(workDirectory, { recursive: true, force: true }).catch(() => {});
  }
});

app.post("/api/documents/:id/review", verifyToken, async (req, res) => {
  // Apenas operadores e admins podem marcar/desmarcar revisão operacional
  if (req.user.role !== 'operador' && req.user.role !== 'admin') {
    return res.status(403).json({ message: 'Acesso negado. Apenas operadores e administradores podem marcar/desmarcar revisão.' });
  }
  try {
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) return res.status(404).json({ message: "Documento não encontrado." });

    const nextNeedsReview = !document.needsReview;
    const actionAt = new Date();
    
    const updated = await prisma.document.update({
      where: { id: req.params.id },
      data: {
        needsReview: nextNeedsReview,
        ...(nextNeedsReview ? {
          approvedBy: "Não identificado",
          approverRole: null,
          userApprovalStatus: "Pendente",
          auditorViewedAt: null,
          auditViewedBy: null,
        } : {}),
      }
    });

    const currentRevNum = document.rev && !isNaN(Number(document.rev)) ? Number(document.rev) : 0;

    await appendAuditLog({
      key: `review|${document.id}|${currentRevNum}|${actionAt.getTime()}`,
      type: "Revisão",
      documentId: document.id,
      documentName: document.title,
      actor: req.user.name,
      date: actionAt,
      status: nextNeedsReview ? "Pendente de revisão" : "Revisado",
      details: nextNeedsReview ? "Revisão desmarcada pelo operador" : "Revisão confirmada pelo operador",
    });

    res.json({
      ...updated,
      revisoes: await getDocumentRevisions(document.id),
    });
  } catch {
    res.status(500).json({ message: "Erro ao atualizar revisão." });
  }
});

async function approveDocumentRevision(document, user) {
  const today = new Date();
  const formattedDate = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
  const currentRevNum = document.rev && !isNaN(Number(document.rev)) ? Number(document.rev) : 0;
  const newRevisionNumber = String(currentRevNum + 1);

  const updated = await prisma.document.update({
    where: { id: document.id },
    data: {
      approvedBy: user.name,
      approverRole: null,
      userApprovalStatus: "Aprovado",
      date: formattedDate,
      rev: newRevisionNumber,
      needsReview: false,
    }
  });

  await appendAuditLog({
    key: `approval|${document.id}|${newRevisionNumber}|${today.getTime()}`,
    type: "Aprovação",
    documentId: document.id,
    documentName: document.title,
    actor: user.name,
    date: today,
    status: "Aprovado",
    details: `Revisão aprovada por ${user.name}`,
  });

  return {
    ...updated,
    revisoes: await getDocumentRevisions(document.id),
  };
}

async function disapproveDocumentRevision(document, user) {
  const today = new Date();
  const updated = await prisma.document.update({
    where: { id: document.id },
    data: {
      approvedBy: "Não identificado",
      approverRole: null,
      userApprovalStatus: "Desaprovado",
      needsReview: true,
      auditorViewedAt: null,
      auditViewedBy: null,
    }
  });

  await appendAuditLog({
    key: `disapproval|${document.id}|${document.rev}|${today.getTime()}`,
    type: "Desaprovação",
    documentId: document.id,
    documentName: document.title,
    actor: user.name,
    date: today,
    status: "Desaprovado",
    details: `Revisão ${document.rev} desaprovada por ${user.name}. Documento retornou para revisão operacional.`,
  });

  return {
    ...updated,
    revisoes: await getDocumentRevisions(document.id),
  };
}

app.post("/api/documents/:id/approve", verifyToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'user') {
    return res.status(403).json({ message: 'Acesso negado. Apenas usuários e administradores podem aprovar revisões de documentos.' });
  }
  try {
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) {
      return res.status(404).json({ message: 'Documento não encontrado.' });
    }
    if (document.needsReview) {
      return res.status(400).json({ message: 'Aguarde até que o operador conclua a revisão.' });
    }
    if (document.hasNonConformity && !document.nonConformityResolvedAt) {
      return res.status(400).json({ message: 'Não é possível aprovar um documento com não-conformidade pendente.' });
    }

    res.json(await approveDocumentRevision(document, req.user));
  } catch (error) {
    console.error("Falha ao aprovar o documento:", error);
    res.status(500).json({ message: 'Erro interno no servidor.' });
  }
});

app.post("/api/documents/:id/disapprove", verifyToken, async (req, res) => {
  if (req.user.role !== 'admin' && req.user.role !== 'user') {
    return res.status(403).json({ message: 'Acesso negado. Apenas usuários e administradores podem desaprovar revisões de documentos.' });
  }
  try {
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) {
      return res.status(404).json({ message: 'Documento não encontrado.' });
    }

    res.json(await disapproveDocumentRevision(document, req.user));
  } catch (error) {
    console.error("Falha ao desaprovar o documento:", error);
    res.status(500).json({ message: 'Erro interno no servidor.' });
  }
});

// Rotas de Usuários
app.get('/api/access-groups', verifyToken, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ message: 'Acesso negado.' });
    const groups = await prisma.accessGroup.findMany({
        orderBy: { name: 'asc' },
        include: { _count: { select: { users: true, documents: true } } },
    });
    res.json(groups);
});

app.post('/api/access-groups', verifyToken, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ message: 'Acesso negado.' });
    const name = String(req.body?.name || '').trim();
    const description = String(req.body?.description || '').trim();
    if (name.length < 2 || name.length > 60) {
        return res.status(400).json({ message: 'O nome do grupo deve ter entre 2 e 60 caracteres.' });
    }
    if (description.length > 250) return res.status(400).json({ message: 'A descrição não pode exceder 250 caracteres.' });
    try {
        const group = await prisma.accessGroup.create({ data: { name, description } });
        res.status(201).json({ ...group, _count: { users: 0, documents: 0 } });
    } catch (error) {
        if (error.code === 'P2002') return res.status(409).json({ message: 'Já existe um grupo com esse nome.' });
        res.status(500).json({ message: 'Não foi possível criar o grupo de acesso.' });
    }
});

app.delete('/api/access-groups/:id', verifyToken, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ message: 'Acesso negado.' });
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Grupo inválido.' });
    const group = await prisma.accessGroup.findUnique({ where: { id }, include: { _count: { select: { documents: true } } } });
    if (!group) return res.status(404).json({ message: 'Grupo não encontrado.' });
    if (group._count.documents > 0) {
        return res.status(409).json({ message: 'Este grupo está associado a documentos. Remova ou altere essas permissões antes de excluí-lo.' });
    }
    await prisma.accessGroup.delete({ where: { id } });
    res.status(204).send();
});

app.get('/api/users', verifyToken, async (req, res) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Acesso negado.' });
    }
    res.json(await getUsers());
});

app.post('/api/users', verifyToken, addUserValidationRules, validateRequest, async (req, res) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Acesso negado.' });
    }
    try {
        const newUser = await addUser(req.body);
        res.status(201).json(newUser);
    } catch (_error) {
        res.status(400).json({ message: _error.message || 'Erro ao criar usuário.' });
    }
});

app.put('/api/users/:id', verifyToken, updateUserValidationRules, validateRequest, async (req, res) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Acesso negado.' });
    }
    const result = await updateUser(Number(req.params.id), req.body);
    if (result.error) {
        return res.status(result.status).json({ message: result.error });
    }
    res.json(result.user);
});

app.patch('/api/documents/:id/access', verifyToken, async (req, res) => {
    if (req.user.role !== 'admin') return res.status(403).json({ message: 'Acesso negado.' });
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) return res.status(404).json({ message: 'Documento não encontrado.' });
    try {
        const { accessMode, groupIds } = req.body || {};
        await saveDocumentAccess(document.id, accessMode, groupIds);
        res.json({ ok: true });
    } catch (error) {
        res.status(400).json({ message: error.message || 'Não foi possível atualizar as permissões do documento.' });
    }
});

app.delete('/api/users/:id', verifyToken, async (req, res) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ message: 'Acesso negado.' });
    }
    const targetId = Number(req.params.id);
    if (targetId === req.user.userId) {
        return res.status(400).json({ message: 'Você não pode excluir o próprio usuário logado.' });
    }
    const success = await deleteUser(targetId);
    if (success) {
        res.status(204).send();
    } else {
        res.status(404).json({ message: 'Usuário não encontrado.' });
    }
});

function isValidDocumentMagicBytes(buffer, ext) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) return false;
  if (ext === ".pdf") {
    return buffer.subarray(0, 4).toString("ascii") === "%PDF";
  }
  if (ext === ".docx" || ext === ".xlsx") {
    return buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
  }
  return false;
}

app.post(
  "/api/documents/upload",
  verifyToken,
  express.raw({ type: "*/*", limit: "21mb" }),
  async (req, res) => {
    if (req.user.role !== "admin") {
      return res.status(403).json({ message: "Acesso negado. Apenas administradores podem enviar documentos." });
    }
    try {
      const rawFolder = String(req.get("X-Target-Folder") || "").trim();
      let rawFileName;
      try {
        rawFileName = decodeURIComponent(String(req.get("X-File-Name") || "")).trim();
      } catch {
        return res.status(400).json({ message: "Nome de arquivo inválido." });
      }

      const target = resolveUploadTarget({ targetFolder: rawFolder, fileName: rawFileName });
      if (target.error) {
        return res.status(target.status).json({ message: target.error });
      }
      const { safeFileName, ext, documentId, targetFolder } = target;

      const existingWithSameId = await prisma.document.findUnique({
        where: { id: documentId },
        select: { sourceFile: true },
      });
      const targetRelativePath = `${targetFolder}/${safeFileName}`;
      if (
        existingWithSameId
        && existingWithSameId.sourceFile.replace(/\\/g, "/").normalize("NFC") !== targetRelativePath
      ) {
        return res.status(409).json({
          message: `Já existe um documento "${documentId}" salvo em ${existingWithSameId.sourceFile}. Envie para essa pasta para substituí-lo ou renomeie o arquivo.`,
        });
      }

      let requestedAccess;
      try {
        const accessMode = String(req.get('X-Access-Mode') || 'all');
        const groupIds = JSON.parse(String(req.get('X-Access-Group-Ids') || '[]'));
        requestedAccess = await normalizeDocumentAccess(accessMode, groupIds);
      } catch (error) {
        return res.status(400).json({ message: error.message || 'Permissões de acesso inválidas.' });
      }

      const fileBuffer = req.body;
      if (!Buffer.isBuffer(fileBuffer) || fileBuffer.length === 0) {
        return res.status(400).json({ message: "Arquivo vazio ou inválido." });
      }
      if (fileBuffer.length > 20 * 1024 * 1024) {
        return res.status(400).json({ message: "Arquivo excede o limite máximo de 20 MB." });
      }
      if (!isValidDocumentMagicBytes(fileBuffer, ext)) {
        return res.status(400).json({ message: "O conteúdo do arquivo não corresponde a um PDF, DOCX ou XLSX válido." });
      }

      const folderPath = path.resolve(documentsRoot, targetFolder);
      const destPath = path.resolve(folderPath, safeFileName);
      if (!destPath.startsWith(`${folderPath}${path.sep}`)) {
        return res.status(400).json({ message: "Caminho de destino inválido." });
      }

      if (requestedAccess.accessMode === 'groups') {
        const existingDocument = await prisma.document.findUnique({ where: { id: documentId }, select: { id: true } });
        if (existingDocument) await saveDocumentAccess(documentId, requestedAccess.accessMode, requestedAccess.groupIds);
      }
      pendingDocumentAccess.set(documentId, requestedAccess);

      let existed = false;
      try {
        await fs.access(destPath);
        existed = true;
      } catch {
        existed = false;
      }

      try {
        await fs.mkdir(folderPath, { recursive: true });
        await fs.writeFile(destPath, fileBuffer);
      } catch (error) {
        pendingDocumentAccess.delete(documentId);
        throw error;
      }

      await queueCatalogRebuild();
      if (pendingDocumentAccess.has(documentId)) {
        pendingDocumentAccess.delete(documentId);
        return res.status(500).json({ message: 'O arquivo foi recebido, mas não foi possível aplicar suas permissões. O documento permanece bloqueado para usuários sem acesso.' });
      }

      const docId = extractDocumentId(destPath);
      const savedDoc = await prisma.document.findUnique({ where: { id: docId } });
      const autoApproved = Boolean(savedDoc && !savedDoc.needsReview && savedDoc.approvedBy !== "Não identificado");

      await appendAuditLog({
        key: `upload|${docId}|${Date.now()}`,
        type: "Alteração",
        documentId: docId,
        documentName: savedDoc?.title || safeFileName,
        actor: req.user.name,
        date: new Date(),
        status: autoApproved ? "Aprovado" : "Pendente de revisão",
        details: existed
          ? `Arquivo substituído via painel admin em ${targetFolder}/${safeFileName}`
          : `Novo arquivo enviado via painel admin para ${targetFolder}/${safeFileName}`,
      });

      const docs = await findDocumentsForUser(req.user);
      res.status(existed ? 200 : 201).json({
        ok: true,
        replaced: existed,
        autoApproved,
        approvedBy: autoApproved ? savedDoc.approvedBy : null,
        file: `${targetFolder}/${safeFileName}`,
        documentId: docId,
        documents: await formatDocumentsWithRevisions(docs, { includeAccessMetadata: true }),
      });
    } catch (error) {
      console.error("Erro no upload de documento:", error);
      res.status(500).json({ message: "Erro interno ao salvar documento." });
    }
  }
);

app.post("/api/reimport", verifyToken, async (req, res) => {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ message: 'Acesso negado. Apenas administradores podem forçar reimportação.' });
  }
  await rebuildCatalog();
  const docs = await findDocumentsForUser(req.user);
  res.json({ ok: true, documents: await formatDocumentsWithRevisions(docs, { includeAccessMetadata: true }) });
});

// Rotas de Não-Conformidade (NonConformity)
app.get("/api/non-conformities", verifyToken, async (req, res) => {
  if (req.user.role === 'leitor') return res.sendStatus(403);
  try {
    const visibleDocuments = await prisma.document.findMany({
      where: await documentAccessWhere(req.user),
      select: { id: true },
    });
    const list = await prisma.nonConformity.findMany({
      where: { documentId: { in: visibleDocuments.map(({ id }) => id) } },
      orderBy: { createdAt: 'desc' }
    });
    res.json(list);
  } catch {
    res.status(500).json({ message: "Erro ao carregar não-conformidades." });
  }
});

app.post("/api/non-conformities", verifyToken, async (req, res) => {
  if (req.user.role !== 'auditor' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas auditores e administradores podem registrar não-conformidades." });
  }
  try {
    const { documentId, documentName, description } = req.body;
    if (!documentId || !documentName || !description) {
      return res.status(400).json({ message: "Todos os campos são obrigatórios." });
    }
    if (!await canAccessDocument(req.user, documentId)) {
      return res.status(404).json({ message: "Documento não encontrado." });
    }
    if (description.length > 5000) {
      return res.status(400).json({ message: "A descrição não pode exceder 5000 caracteres." });
    }

    const today = new Date();
    const formattedDate = formatAuditDate(today);

    const nc = await prisma.nonConformity.create({
      data: {
        documentId,
        documentName,
        auditorName: req.user.name,
        description: description.trim(),
        date: formattedDate,
        status: "Pendente",
      }
    });

    await syncDocumentNonConformityStatus(documentId);

    // Registrar no AuditLog também para rastreabilidade ISO 27001
    await appendAuditLog({
      key: `nc|${nc.id}|${today.getTime()}`,
      type: "Não-Conformidade",
      documentId,
      documentName,
      actor: req.user.name,
      date: today,
      status: "Registrada",
      details: `Não-conformidade registrada pelo auditor: ${description.trim().slice(0, 100)}`,
    });

    res.status(201).json(nc);
  } catch {
    res.status(500).json({ message: "Erro ao salvar não-conformidade." });
  }
});

// Tratar Não-Conformidade (Executada pelo perfil Operador)
app.post("/api/non-conformities/:id/treat", verifyToken, async (req, res) => {
  if (req.user.role !== 'operador' && req.user.role !== 'operator' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas operadores e administradores podem tratar não-conformidades." });
  }
  try {
    const { id } = req.params;
    const { treatmentDesc } = req.body;
    if (!treatmentDesc || !treatmentDesc.trim()) {
      return res.status(400).json({ message: "A descrição do tratamento é obrigatória." });
    }
    if (treatmentDesc.trim().length > 5000) {
      return res.status(400).json({ message: "A descrição do tratamento não pode exceder 5000 caracteres." });
    }

    const nc = await prisma.nonConformity.findUnique({ where: { id: Number(id) } });
    if (!nc) return res.status(404).json({ message: "Não-conformidade não encontrada." });
    if (!await canAccessDocument(req.user, nc.documentId)) return res.status(404).json({ message: "Não-conformidade não encontrada." });
    if (nc.status !== 'Pendente') {
      return res.status(400).json({ message: "Apenas não-conformidades pendentes podem ser tratadas." });
    }

    const today = new Date();
    const formattedDate = formatAuditDate(today);

    const updatedNc = await prisma.nonConformity.update({
      where: { id: Number(id) },
      data: {
        status: "Tratada",
        treatmentDesc: treatmentDesc.trim(),
        treatmentDate: formattedDate,
        operatorName: req.user.name,
      }
    });

    await appendAuditLog({
      key: `nc-treat|${id}|${today.getTime()}`,
      type: "Não-Conformidade",
      documentId: nc.documentId,
      documentName: nc.documentName,
      actor: req.user.name,
      date: today,
      status: "Tratada",
      details: `Tratamento aplicado pelo operador: ${treatmentDesc.trim().slice(0, 100)}`,
    });

    res.json(updatedNc);
  } catch {
    res.status(500).json({ message: "Erro ao registrar tratamento da não-conformidade." });
  }
});

// Aprovar Tratamento da Não-Conformidade (Executada pelo perfil Usuário)
app.post("/api/non-conformities/:id/approve", verifyToken, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas usuários e administradores podem aprovar o tratamento de não-conformidades." });
  }
  try {
    const { id } = req.params;

    const nc = await prisma.nonConformity.findUnique({ where: { id: Number(id) } });
    if (!nc) return res.status(404).json({ message: "Não-conformidade não encontrada." });
    if (!await canAccessDocument(req.user, nc.documentId)) return res.status(404).json({ message: "Não-conformidade não encontrada." });
    if (nc.status !== 'Tratada') {
      return res.status(400).json({ message: "Esta não-conformidade ainda não foi tratada pelo operador." });
    }

    const today = new Date();
    const formattedDate = formatAuditDate(today);

    const updatedNc = await prisma.nonConformity.update({
      where: { id: Number(id) },
      data: {
        status: "Aprovada",
        approvalDate: formattedDate,
        approverName: req.user.name,
      }
    });

    await syncDocumentNonConformityStatus(nc.documentId);

    await appendAuditLog({
      key: `nc-approve|${id}|${today.getTime()}`,
      type: "Não-Conformidade",
      documentId: nc.documentId,
      documentName: nc.documentName,
      actor: req.user.name,
      date: today,
      status: "Aprovada",
      details: `Tratamento da não-conformidade aprovado por ${req.user.name}`,
    });

    res.json(updatedNc);
  } catch {
    res.status(500).json({ message: "Erro ao aprovar tratamento da não-conformidade." });
  }
});

// Reprovar Tratamento da Não-Conformidade (Retorna para Pendente)
app.post("/api/non-conformities/:id/reject", verifyToken, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas usuários e administradores podem reprovar o tratamento de não-conformidades." });
  }
  try {
    const { id } = req.params;
    const { reason } = req.body || {};

    const nc = await prisma.nonConformity.findUnique({ where: { id: Number(id) } });
    if (!nc) return res.status(404).json({ message: "Não-conformidade não encontrada." });
    if (!await canAccessDocument(req.user, nc.documentId)) return res.status(404).json({ message: "Não-conformidade não encontrada." });
    if (nc.status !== 'Tratada') {
      return res.status(400).json({ message: "Apenas não-conformidades tratadas podem ser reprovadas." });
    }

    const today = new Date();
    const updatedNc = await prisma.nonConformity.update({
      where: { id: Number(id) },
      data: {
        status: "Pendente",
        approvalDate: null,
        approverName: null,
      }
    });

    await syncDocumentNonConformityStatus(nc.documentId);

    await appendAuditLog({
      key: `nc-reject|${id}|${today.getTime()}`,
      type: "Não-Conformidade",
      documentId: nc.documentId,
      documentName: nc.documentName,
      actor: req.user.name,
      date: today,
      status: "Pendente",
      details: reason?.trim()
        ? `Tratamento reprovado por ${req.user.name}: ${reason.trim().slice(0, 100)}`
        : `Tratamento reprovado por ${req.user.name}. Retornado ao operador.`,
    });

    res.json(updatedNc);
  } catch {
    res.status(500).json({ message: "Erro ao reprovar tratamento da não-conformidade." });
  }
});

app.get("/api/health", (_request, response) => {
  response.json({ ok: true });
});

const watcher = chokidar.watch(documentsRoot, {
  ignoreInitial: true,
  awaitWriteFinish: { stabilityThreshold: 1000, pollInterval: 100 },
});
watcher
  .on("add", scheduleCatalogRebuild)
  .on("change", scheduleCatalogRebuild)
  .on("unlink", scheduleCatalogRebuild)
  .on("error", (error) => console.error("Erro ao observar documentos:", error.message));

// Aprovar Revisão (Perfil Usuário/Admin)
app.post("/api/documents/:id/user-approve", verifyToken, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas usuários e administradores podem aprovar revisões." });
  }
  try {
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) return res.status(404).json({ message: "Documento não encontrado." });
    if (document.needsReview) {
      return res.status(400).json({ message: "Aguarde até que o operador conclua a revisão." });
    }
    if (document.hasNonConformity && !document.nonConformityResolvedAt) {
      return res.status(400).json({ message: "Não é possível aprovar um documento com não-conformidade pendente." });
    }

    res.json(await approveDocumentRevision(document, req.user));
  } catch {
    res.status(500).json({ message: "Erro ao aprovar revisão." });
  }
});

// Desaprovar Revisão (Perfil Usuário/Admin)
app.post("/api/documents/:id/user-disapprove", verifyToken, async (req, res) => {
  if (req.user.role !== 'user' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas usuários e administradores podem desaprovar revisões." });
  }
  try {
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) return res.status(404).json({ message: "Documento não encontrado." });

    res.json(await disapproveDocumentRevision(document, req.user));
  } catch {
    res.status(500).json({ message: "Erro ao desaprovar revisão." });
  }
});

// Marcar Documento como Visualizado pelo Auditor
app.post("/api/documents/:id/auditor-viewed", verifyToken, async (req, res) => {
  if (req.user.role !== 'auditor' && req.user.role !== 'admin') {
    return res.status(403).json({ message: "Apenas auditores e administradores podem marcar como visualizado." });
  }
  try {
    const document = await findDocumentForUser(req.params.id, req.user);
    if (!document) return res.status(404).json({ message: "Documento não encontrado." });
    if (document.needsReview || document.approvedBy === "Não identificado") {
      return res.status(400).json({ message: "O documento precisa ser revisado e aprovado antes do visto do auditor." });
    }
    if (document.hasNonConformity && !document.nonConformityResolvedAt) {
      return res.status(400).json({ message: "Não é possível aprovar para a ISO com não-conformidade em aberto." });
    }

    const today = new Date();
    const formattedDate = formatAuditDate(today);

    const updated = await prisma.document.update({
      where: { id: req.params.id },
      data: {
        auditorViewedAt: formattedDate,
        auditViewedBy: req.user.name
      }
    });

    await appendAuditLog({
      key: `audit-view|${document.id}|${today.getTime()}`,
      type: "Auditoria",
      documentId: document.id,
      documentName: document.title,
      actor: req.user.name,
      date: today,
      status: "Visualizado",
      details: `Documento visualizado e aprovado pelo auditor: ${req.user.name}`
    });

    res.json({
      ...updated,
      revisoes: await getDocumentRevisions(document.id),
    });
  } catch {
    res.status(500).json({ message: "Erro ao marcar como visualizado." });
  }
});

// Assistente IA do SGI (Estilo NotebookLM com Grounding nos Documentos Autorizados)
const assistantLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  message: { message: "Limite de perguntas por minuto atingido. Aguarde alguns instantes." },
  standardHeaders: true,
  legacyHeaders: false,
});

app.get("/api/assistant/status", verifyToken, (_req, res) => {
  res.json(getAssistantStatus());
});

app.post("/api/assistant/ask", verifyToken, assistantLimiter, async (req, res) => {
  try {
    const { question, history, documentIds } = req.body || {};
    const allowedDocuments = await findDocumentsForUser(req.user);
    const result = await askAssistant({
      question,
      history,
      allowedDocuments,
      selectedDocumentIds: Array.isArray(documentIds) ? documentIds : null,
      dataDir: path.join(root, ".data"),
    });
    res.json(result);
  } catch (error) {
    const status = error?.status || 500;
    if (status === 500) {
      console.error("Erro no Assistente IA:", error);
    }
    res.status(status).json({
      message: status === 500
        ? "Não foi possível consultar a API do Gemini no momento. Verifique a chave GEMINI_API_KEY e a conexão."
        : error.message,
    });
  }
});

// ==========================================
// Servir Frontend Compilado (React)
// ==========================================

// Servir arquivos estáticos do frontend compilado
app.use(express.static(path.join(root, "dist")));

// SPA Fallback: Middleware para servir index.html em rotas não encontradas
app.use((req, res) => {
  // Se não for requisição para /api/, servir index.html
  if (!req.path.startsWith("/api/")) {
    res.sendFile(path.join(root, "dist", "index.html"));
  } else {
    res.status(404).json({ message: "Endpoint não encontrado" });
  }
});

app.listen(port, () => {
  console.log(`API SGI documental disponível em http://localhost:${port}`);
});
