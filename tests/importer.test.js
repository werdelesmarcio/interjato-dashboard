import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import {
  extractDocumentId,
  folderForDocumentId,
  resolveUploadTarget,
  extractElectronicSignature,
  importDocument,
} from "../server/importer.js";

const documentsRoot = path.resolve("documents");

function buildUnsignedMinimalPdf() {
  const pdf = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>\nendobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n186\n%%EOF\n";
  return Buffer.from(pdf, "ascii");
}

test("extractDocumentId extrai códigos padronizados e preserva nomes de arquivos salvos", () => {
  assert.equal(extractDocumentId("documents/ITs/IT 01.pdf"), "IT 01");
  assert.equal(extractDocumentId("documents/ITs/IT_05_Backup.pdf"), "IT_05");
  assert.equal(extractDocumentId("documents/PGs/PG 19.pdf"), "PG 19");
  assert.equal(extractDocumentId("documents/MSGSI, SoA/SoA.pdf"), "SoA");
  assert.equal(extractDocumentId("documents/MSGSI, SoA/MSGSI.pdf"), "MSGSI");
  assert.equal(extractDocumentId("documents/Outros/Catálogo de Serviços.pdf"), "Catálogo de Serviços");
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

  assert.ok(resolveUploadTarget({ targetFolder: "Outros", fileName: "script.exe" }).error);
  assert.ok(resolveUploadTarget({ targetFolder: "Outros", fileName: ".pdf" }).error);
});

test("importDocument reconhece assinaturas eletrônicas válidas (ICP-Brasil e Gov.br) como revisado e aprovado sem expor CPF", async () => {
  const pg19 = await importDocument(path.join(documentsRoot, "PGs", "PG 19.pdf"), documentsRoot);
  assert.equal(pg19.id, "PG 19");
  assert.equal(pg19.title, "Proteção de Dados Pessoais");
  assert.equal(pg19.needsReview, false);
  assert.equal(pg19.userApprovalStatus, "Aprovado");
  assert.equal(pg19.approvedBy, "Erich Matos Rodrigues");
  assert.ok(!/\d/.test(pg19.approvedBy));
  assert.equal(pg19.electronicSignature?.provider, "ICP-Brasil");

  const pol02 = await importDocument(path.join(documentsRoot, "POLs", "POL 02.pdf"), documentsRoot);
  assert.equal(pol02.needsReview, false);
  assert.equal(pol02.userApprovalStatus, "Aprovado");
  assert.equal(pol02.approvedBy, "Thenio Gustavo Mesquita Soares");

  const it01 = await importDocument(path.join(documentsRoot, "ITs", "IT 01.pdf"), documentsRoot);
  assert.equal(it01.needsReview, false);
  assert.equal(it01.userApprovalStatus, "Aprovado");
  assert.equal(it01.approvedBy, "Phlidmann Delfino Souto");
  assert.equal(it01.electronicSignature?.provider, "Gov.br");
});

test("arquivos sem assinatura eletrônica ou adulterados permanecem pendentes de revisão e aprovação", async () => {
  // 1. PDF adulterado após assinatura falha na verificação criptográfica
  const signedBuf = await fs.readFile(path.join(documentsRoot, "POLs", "POL 02.pdf"));
  const tamperedBuf = Buffer.from(signedBuf);
  tamperedBuf[20] = tamperedBuf[20] ^ 0xff;
  const tamperedSig = await extractElectronicSignature(tamperedBuf, ".pdf");
  assert.equal(tamperedSig, null);

  // 2. PDF válido sem assinatura entra como pendente de revisão e não aprovado
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sgi-unsigned-test-"));
  try {
    const outrosDir = path.join(tmpRoot, "Outros");
    await fs.mkdir(outrosDir, { recursive: true });
    const unsignedPdfPath = path.join(outrosDir, "Rascunho Sem Assinatura.pdf");
    await fs.writeFile(unsignedPdfPath, buildUnsignedMinimalPdf("Rascunho interno"));

    const unsignedDoc = await importDocument(unsignedPdfPath, tmpRoot);
    assert.equal(unsignedDoc.id, "Rascunho Sem Assinatura");
    assert.equal(unsignedDoc.category, "Outros");
    assert.equal(unsignedDoc.electronicSignature, null);
    assert.equal(unsignedDoc.needsReview, true);
    assert.equal(unsignedDoc.approvedBy, "Não identificado");
    assert.equal(unsignedDoc.userApprovalStatus, "Pendente");

    // 3. Planilha XLSX sem assinatura também permanece pendente
    const zip = new JSZip();
    zip.file(
      "xl/workbook.xml",
      '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Plan1" sheetId="1" r:id="rId1"/></sheets></workbook>'
    );
    zip.file("xl/_rels/workbook.xml.rels", '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
    zip.file("xl/worksheets/sheet1.xml", '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row></sheetData></worksheet>');
    const xlsxPath = path.join(outrosDir, "Controle Interno.xlsx");
    await fs.writeFile(xlsxPath, await zip.generateAsync({ type: "nodebuffer" }));

    const unsignedXlsx = await importDocument(xlsxPath, tmpRoot);
    assert.equal(unsignedXlsx.electronicSignature, null);
    assert.equal(unsignedXlsx.needsReview, true);
    assert.equal(unsignedXlsx.approvedBy, "Não identificado");
    assert.equal(unsignedXlsx.userApprovalStatus, "Pendente");
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
