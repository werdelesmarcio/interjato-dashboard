import test from "node:test";
import assert from "node:assert/strict";
import { chunkDocument, computeLexicalScore, htmlToPlainBlocks } from "../server/assistant.js";

test("htmlToPlainBlocks e chunkDocument extraem parágrafos e tabelas com cabeçalho de identificação", () => {
  const doc = {
    id: "PG 19",
    title: "Proteção de Dados Pessoais",
    category: "Procedimento",
    rev: "2",
    contentHtml: "<h1>Objetivo</h1><p>Garantir conformidade com a LGPD.</p><table><tr><th>Papel</th><th>Ação</th></tr><tr><td>DPO</td><td>Atender titulares</td></tr></table>",
  };

  const blocks = htmlToPlainBlocks(doc.contentHtml);
  assert.ok(blocks.some((b) => b.includes("Garantir conformidade com a LGPD.")));
  assert.ok(blocks.some((b) => b.includes("DPO | Atender titulares")));

  const chunks = chunkDocument(doc);
  assert.equal(chunks.length, 1);
  assert.ok(chunks[0].text.includes("[Documento: PG 19 — Proteção de Dados Pessoais"));
});

test("computeLexicalScore prioriza documentos relevantes com tolerância a acentos e menção ao código", () => {
  const docTarget = { id: "Catalogo de Serviços", title: "Catalogo de Serviços" };
  const docOther = { id: "IT 04", title: "Gestão de Ativos" };

  const scoreTarget = computeLexicalScore(
    "Quais serviços constam no Catálogo de Serviços?",
    docTarget,
    "Catálogo de serviços de monitoramento SOC 24x7 e resposta a incidentes."
  );
  const scoreOther = computeLexicalScore(
    "Quais serviços constam no Catálogo de Serviços?",
    docOther,
    "Inventário físico de notebooks e servidores."
  );

  assert.ok(scoreTarget > scoreOther);
});
