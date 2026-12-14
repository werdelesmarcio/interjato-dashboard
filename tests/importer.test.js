import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  extractDocumentId,
  folderForDocumentId,
  resolveUploadTarget,
  importDocument,
} from "../server/importer.js";

const documentsRoot = path.resolve("documents");

test("extractDocumentId extrai códigos padronizados e preserva nomes de arquivos salvos", () => {
  assert.equal(extractDocumentId("documents/ITs/IT 01.pdf"), "IT 01");
  assert.equal(extractDocumentId("documents/ITs/IT_05_Backup.pdf"), "IT_05");
  assert.equal(extractDocumentId("documents/PGs/PG 19.pdf"), "PG 19");
  assert.equal(extractDocumentId("documents/MSGSI, SoA/SoA.pdf"), "SoA");
  assert.equal(extractDocumentId("documents/MSGSI, SoA/MSGSI.pdf"), "MSGSI");
  assert.equal(extractDocumentId("documents/Outros/Catálogo de Serviços.pdf"), "Catálogo de Serviços");
  // NFD (acentos decompostos, comum em macOS/uploads) normalizado para NFC
  const nfdName = "Cata\u0301logo de Servic\u0327os.pdf";
  assert.equal(extractDocumentId(nfdName), "Catálogo de Serviços");
});

test("folderForDocumentId e resolveUploadTarget roteiam IT, PG, REG, POL, MSGSI, SOA e enviam o restante para Outros", () => {
  assert.equal(folderForDocumentId("IT 01.pdf"), "ITs");
  assert.equal(folderForDocumentId("IT_01_Procedimento.docx"), "ITs");
  assert.equal(folderForDocumentId("PG 19.pdf"), "PGs");
  assert.equal(folderForDocumentId("REG 09 - Analise.xlsx"), "REGs");
  assert.equal(folderForDocumentId("POL 02.pdf"), "POLs");
  assert.equal(folderForDocumentId("MSGSI.pdf"), "MSGSI, SoA");
  assert.equal(folderForDocumentId("MSGSI - Manual.pdf"), "MSGSI, SoA");
  assert.equal(folderForDocumentId("SoA.pdf"), "MSGSI, SoA");
  assert.equal(folderForDocumentId("SoA 2026.xlsx"), "MSGSI, SoA");

  // Qualquer documento fora de IT, PG, REG, MSGSI, SOA, POL vai para Outros
  assert.equal(folderForDocumentId("Catálogo de Serviços.pdf"), "Outros");
  assert.equal(folderForDocumentId("PL 01.pdf"), "Outros");
  assert.equal(folderForDocumentId("Politica de Ferias.pdf"), "Outros");
  assert.equal(folderForDocumentId("Quadro Pessoal.pdf"), "Outros");

  const catalogoTarget = resolveUploadTarget({
    targetFolder: "Outros",
    fileName: "Cata\u0301logo de Servic\u0327os.pdf",
  });
  assert.equal(catalogoTarget.error, undefined);
  assert.equal(catalogoTarget.safeFileName, "Catálogo de Serviços.pdf");
  assert.equal(catalogoTarget.documentId, "Catálogo de Serviços");
  assert.equal(catalogoTarget.targetFolder, "Outros");

  // Sem X-Target-Folder explícito também resolve automaticamente para Outros
  const autoTarget = resolveUploadTarget({
    targetFolder: "",
    fileName: "Catálogo de Serviços.pdf",
  });
  assert.equal(autoTarget.targetFolder, "Outros");

  // Bloqueia extensões inválidas ou nomes vazios
  assert.ok(resolveUploadTarget({ targetFolder: "Outros", fileName: "script.exe" }).error);
  assert.ok(resolveUploadTarget({ targetFolder: "Outros", fileName: ".pdf" }).error);
});

test("importDocument aplica overrides nos documentos padrão e usa o nome salvo para documentos em Outros", async () => {
  const pg19 = await importDocument(path.join(documentsRoot, "PGs", "PG 19.pdf"), documentsRoot);
  assert.equal(pg19.id, "PG 19");
  assert.equal(pg19.category, "Procedimento");
  assert.equal(pg19.title, "Proteção de Dados Pessoais");

  const pol02 = await importDocument(path.join(documentsRoot, "POLs", "POL 02.pdf"), documentsRoot);
  assert.equal(pol02.id, "POL 02");
  assert.equal(pol02.category, "Política");
  assert.equal(pol02.title, "Controle de Segurança Física");

  const soa = await importDocument(path.join(documentsRoot, "MSGSI, SoA", "SoA.pdf"), documentsRoot);
  assert.equal(soa.id, "SoA");
  assert.equal(soa.category, "Declaração de Aplicabilidade");
  assert.equal(soa.title, "Declaração de Aplicabilidade (SoA)");

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sgi-outros-test-"));
  try {
    const outrosDir = path.join(tmpRoot, "Outros");
    await fs.mkdir(outrosDir, { recursive: true });
    const samplePdf = path.join(documentsRoot, "ITs", "IT 01.pdf");
    const catalogoPath = path.join(outrosDir, "Catálogo de Serviços.pdf");
    await fs.copyFile(samplePdf, catalogoPath);

    const catalogo = await importDocument(catalogoPath, tmpRoot);
    assert.equal(catalogo.id, "Catálogo de Serviços");
    assert.equal(catalogo.title, "Catálogo de Serviços");
    assert.equal(catalogo.category, "Outros");
    assert.equal(catalogo.sourceFile, path.join("Outros", "Catálogo de Serviços.pdf"));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
