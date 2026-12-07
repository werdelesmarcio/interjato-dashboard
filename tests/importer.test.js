import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { extractDocumentId, importDocument } from "../server/importer.js";

const documentsRoot = path.resolve("documents");

test("extractDocumentId extrai códigos padronizados e nomes especiais", () => {
  assert.equal(extractDocumentId("documents/ITs/IT 01.pdf"), "IT 01");
  assert.equal(extractDocumentId("documents/PGs/PG 19.pdf"), "PG 19");
  assert.equal(extractDocumentId("documents/MSGSI, SoA/SoA.pdf"), "SoA");
  assert.equal(extractDocumentId("documents/MSGSI, SoA/MSGSI.pdf"), "MSGSI");
});

test("importDocument aplica overrides mesmo com espaço no nome do arquivo", async () => {
  const pg19 = await importDocument(path.join(documentsRoot, "PGs", "PG 19.pdf"), documentsRoot);
  assert.equal(pg19.id, "PG 19");
  assert.equal(pg19.category, "Procedimento");
  assert.equal(pg19.title, "Proteção de Dados Pessoais");

  const reg16 = await importDocument(path.join(documentsRoot, "REGs", "REG 16.pdf"), documentsRoot);
  assert.equal(reg16.id, "REG 16");
  assert.equal(reg16.category, "Registros");
  assert.equal(reg16.title, "Levantamento de Requisitos Legais Aplicáveis");

  const soa = await importDocument(path.join(documentsRoot, "MSGSI, SoA", "SoA.pdf"), documentsRoot);
  assert.equal(soa.id, "SoA");
  assert.equal(soa.category, "Declaração de Aplicabilidade");
  assert.equal(soa.title, "Declaração de Aplicabilidade (SoA)");
});
