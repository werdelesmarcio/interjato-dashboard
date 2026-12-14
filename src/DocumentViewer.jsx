import { useEffect, useState, useContext, useMemo, useLayoutEffect, useRef } from "react";
import { X, ExternalLink, Download, FileText, AlignLeft, CheckCircle2, XCircle, ChevronDown } from "lucide-react";
import { DashboardContext } from './DashboardContext';

// Utilitários mantidos locais para o componente ficar autônomo, como nos demais.
const CATEGORY_ACCENT = {
  "Continuidade": "#FF8F3D", "Capacidade": "#4FA3FF", "Instrução de Trabalho": "#B892FF",
  "Política": "#FF5D5D", "Procedimento": "#cb1414", "Declaração de Aplicabilidade": "#2FD9A8",
  "Registros": "#F472B6", "Outros": "#38BDF8",
};

const getAccent = (category) => CATEGORY_ACCENT[category] || "#8FA0B3";

const parseDate = (dateStr) => {
  if (!dateStr) return new Date(0);
  const [day, month, year] = dateStr.split("/").map(Number);
  return new Date(year, month - 1, day);
};

const reviewStatus = (dateStr) => {
  const then = parseDate(dateStr);
  const now = new Date();
  const m = (now.getFullYear() - then.getFullYear()) * 12 + (now.getMonth() - then.getMonth());
  if (m < 8) return { label: "Em dia", color: "#2FD9A8" };
  if (m < 12) return { label: "Revisão próxima", color: "#FFC24D" };
  return { label: "Revisão atrasada", color: "#FF5D5D" };
};

// O contentHtml vem do texto bruto do PDF sem escape (server/importer.js), logo
// nao pode ir para dangerouslySetInnerHTML. Vai num iframe sandbox="" (sem
// scripts e sem acesso a origem), com o estilo injetado junto.
const parseSpreadsheetSheets = (contentHtml) => {
  const knownHeaders = ["seq", "fonte", "risco", "area", "comentario", "gravidade", "probabilidade", "significancia", "controlesexistentes", "eficcontroles", "niveldecisao", "plano"];
  const parsed = new DOMParser().parseFromString(contentHtml || "<html><body></body></html>", "text/html");
  const sections = Array.from(parsed.querySelectorAll("section")).filter((section) => section.querySelector("table"));
  const sources = sections.length ? sections : Array.from(parsed.querySelectorAll("table"), (table) => table.parentElement);
  return sources.map((section, index) => {
    const table = section.querySelector("table");
    const rowNodes = Array.from(table.querySelectorAll("tr"));
    const toCells = (row) => Array.from(row?.children || []).map((cell) => cell.textContent || "");
    const rows = rowNodes.map(toCells);
    const scoreRow = (row) => row.reduce((score, cell) => {
      const normalized = cell.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
      return score + Number(knownHeaders.some((header) => normalized === header || normalized.startsWith(header)));
    }, 0);
    const scores = rows.map(scoreRow);
    const bestScore = Math.max(...scores, 0);
    const detectedHeaderIndex = bestScore >= 3 ? scores.indexOf(bestScore) : -1;
    const markedHeaderIndex = rowNodes.indexOf(table.querySelector("thead tr"));
    const headerIndex = detectedHeaderIndex >= 0 ? detectedHeaderIndex : Math.max(0, markedHeaderIndex);
    const preamble = [
      ...Array.from(section.querySelectorAll(".sheet-preamble p"), (paragraph) => paragraph.textContent || ""),
      ...rows.slice(0, headerIndex).map((row) => row.filter(Boolean).join(" | ")).filter(Boolean),
    ];
    return {
      name: section.querySelector("h2")?.textContent?.trim() || `Planilha ${index + 1}`,
      preamble,
      header: rows[headerIndex] || [],
      rows: rows.slice(headerIndex + 1),
    };
  });
};

const SpreadsheetPreview = ({ html }) => {
  const sheets = useMemo(() => parseSpreadsheetSheets(html), [html]);
  const [activeSheetIndex, setActiveSheetIndex] = useState(0);
  if (!sheets.length) return <p style={{ color: "#8FA0B3" }}>Não foi possível exibir os dados desta planilha.</p>;

  return (
    <div className="spreadsheet-preview">
      {sheets.length > 1 && (
        <div className="spreadsheet-sheet-tabs" role="tablist" aria-label="Abas da planilha">
          {sheets.map((sheet, index) => (
            <button
              key={`${sheet.name}-${index}`}
              type="button"
              role="tab"
              aria-selected={activeSheetIndex === index}
              className={activeSheetIndex === index ? "active" : ""}
              onClick={() => setActiveSheetIndex(index)}
            >
              {sheet.name}
            </button>
          ))}
        </div>
      )}
      <SpreadsheetSheetView key={`${sheets[activeSheetIndex].name}-${activeSheetIndex}`} sheet={sheets[activeSheetIndex]} />
    </div>
  );
};

const SpreadsheetSheetView = ({ sheet }) => {
  const gridRef = useRef(null);
  const [maxScroll, setMaxScroll] = useState(1);
  const [scrollPosition, setScrollPosition] = useState(0);
  const columnCount = Math.max(sheet.header.length, ...sheet.rows.map((row) => row.length), 1);
  const columnWidths = Array.from({ length: columnCount }, (_, index) => {
    const title = (sheet.header[index] || "").trim();
    if (!title) return 60;
    const normalizedTitle = title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (/^(seq|id|codigo|numero)$/.test(normalizedTitle)) return 76;
    if (/^(area|unidade)$/.test(normalizedTitle)) return 104;
    if (/^(gravidade|probabilidade|significancia|niveldecisao|eficcontroles)$/.test(normalizedTitle)) {
      return Math.max(142, Math.min(180, title.length * 8 + 36));
    }
    if (/(fonte|risco|comentario|controle|plano|descricao|observacao|acao)/.test(normalizedTitle)) return 224;
    return Math.max(112, Math.min(260, title.length * 8 + 40));
  });
  const tableWidth = columnWidths.reduce((total, width) => total + width, 0);

  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return undefined;
    const updateMaxScroll = () => setMaxScroll(Math.max(1, grid.scrollWidth - grid.clientWidth));
    updateMaxScroll();
    const observer = new ResizeObserver(updateMaxScroll);
    observer.observe(grid);
    if (grid.firstElementChild) observer.observe(grid.firstElementChild);
    return () => observer.disconnect();
  }, [sheet, tableWidth]);

  return (
    <section className="spreadsheet-sheet-view">
      <div style={{ padding: "9px 12px", background: "#E5E9ED", borderBottom: "1px solid #C7CDD3", color: "#30343A", fontSize: 13, fontWeight: 600 }}>
        {sheet.name}
      </div>
      {sheet.preamble.length > 0 && (
        <div className="spreadsheet-grid-preamble">
          {sheet.preamble.map((line, index) => <div key={index}>{line}</div>)}
        </div>
      )}
      <div
        className="spreadsheet-grid-scroll"
        ref={gridRef}
        onScroll={(event) => setScrollPosition(event.currentTarget.scrollLeft)}
      >
        <table className="spreadsheet-grid-table" style={{ width: tableWidth, minWidth: "100%" }}>
          <colgroup>{columnWidths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>
          {sheet.header.length > 0 && <thead><tr>{columnWidths.map((_, index) => <th key={index}>{sheet.header[index] || ""}</th>)}</tr></thead>}
          <tbody>{sheet.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>{row.map((cell, columnIndex) => <td key={columnIndex}>{cell}</td>)}</tr>
          ))}</tbody>
        </table>
      </div>
      <div className="spreadsheet-horizontal-control">
        <button
          type="button"
          aria-label="Mover planilha para a esquerda"
          title="Mover para a esquerda"
          onClick={() => { if (gridRef.current) gridRef.current.scrollLeft -= 240; }}
        >‹</button>
        <input
          type="range"
          min="0"
          max={maxScroll}
          step="1"
          value={Math.min(scrollPosition, maxScroll)}
          aria-label={`Rolagem horizontal da planilha ${sheet.name}`}
          onChange={(event) => {
            const nextPosition = Number(event.target.value);
            setScrollPosition(nextPosition);
            if (gridRef.current) gridRef.current.scrollLeft = nextPosition;
          }}
        />
        <button
          type="button"
          aria-label="Mover planilha para a direita"
          title="Mover para a direita"
          onClick={() => { if (gridRef.current) gridRef.current.scrollLeft += 240; }}
        >›</button>
      </div>
    </section>
  );
};

const buildPreviewDoc = (contentHtml) => `<!doctype html>
<html><head><meta charset="utf-8"><style>
  body { margin: 0; padding: 20px; background: #101720; color: #C4CEDA;
         font: 13.5px/1.5 'Oxanium', system-ui, sans-serif; overflow-wrap: anywhere; }
  h1, h2, h3, h4, h5, h6, strong, b { color: #E7ECF2; line-height: 1.35; }
  h1 { font-size: 1.35rem; } h2 { font-size: 1.2rem; }
  h3, h4, h5, h6 { font-size: 1rem; }
  p { margin: 0 0 1rem; white-space: pre-wrap; }
  a { color: #4FA3FF; }
  table { width: 100%; margin: 1.25rem 0; border-collapse: collapse; font-size: 12.5px; }
  th, td { padding: 10px 12px; border: 1px solid #2A3747; text-align: left; vertical-align: top; }
  th { background: #1A2633; color: #E7ECF2; font-size: 11px; text-transform: uppercase; }
  img { max-width: 100%; height: auto; }
</style></head><body>${contentHtml || "<p>Sem texto extraído para este documento.</p>"}</body></html>`;

const TabButton = ({ active, icon: Icon, children, onClick }) => (
  <button
    onClick={onClick}
    style={{
      display: "flex", alignItems: "center", gap: 6, cursor: "pointer",
      background: active ? "#1B2530" : "transparent",
      border: `1px solid ${active ? "#33445A" : "#1E2836"}`,
      color: active ? "#E7ECF2" : "#8FA0B3",
      borderRadius: 1, padding: "6px 12px", fontSize: 12, fontWeight: 600,
    }}
  >
    <Icon size={14} />
    <span>{children}</span>
  </button>
);

export default function DocumentViewer({ document: doc, onClose }) {
  const isDocx = Boolean(doc?.sourceFile?.toLowerCase().endsWith(".docx"));
  const isXlsx = Boolean(doc?.sourceFile?.toLowerCase().endsWith(".xlsx"));
  const [tab, setTab] = useState("pdf");
  const [showRevisions, setShowRevisions] = useState(false);
  const { user, approveDocumentByUser, disapproveDocumentByUser, markDocumentViewedByAuditor } = useContext(DashboardContext);

  useEffect(() => {
    if (!doc) return undefined;
    const onKeyDown = (e) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [doc, onClose]);

  if (!doc) return null;

  const accent = getAccent(doc.category);
  const status = reviewStatus(doc.date);
  const fileUrl = `/api/documents/${encodeURIComponent(doc.id)}/file`;
  const previewUrl = `/api/documents/${encodeURIComponent(doc.id)}/preview`;
  const originalFileName = doc.sourceFile?.split(/[\\/]/).pop() || `${doc.id}`;
  const revisions = [...(doc.revisoes || [])].reverse();

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed", inset: 0, zIndex: 100, background: "rgba(4,6,9,0.78)",
        display: "flex", alignItems: "center", justifyContent: "center", padding: "3vh 3vw",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={doc.title}
        style={{
          background: "#0D1218", border: "1px solid #1E2836", borderRadius: 1,
          width: "100%", maxWidth: 1180, maxHeight: "94vh",
          display: "flex", flexDirection: "column", overflow: "hidden",
          boxShadow: "0 24px 60px rgba(0,0,0,0.55)",
        }}
      >
        <header style={{
          display: "flex", alignItems: "flex-start", gap: 16, padding: "18px 20px",
          borderBottom: "1px solid #1E2836", background: "#121821", flexShrink: 0,
        }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="mono" style={{ fontSize: 11, color: accent, fontWeight: 600, marginBottom: 4 }}>
              {doc.id === doc.title ? `REV ${doc.rev}` : `${doc.id} · REV ${doc.rev}`}
            </div>
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: "#E7ECF2", lineHeight: 1.3 }}>
              {doc.title}
            </h3>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginTop: 8 }}>
              <span style={{ fontSize: 9.5, padding: "2px 6px", borderRadius: 1, background: `${accent}1F`, color: accent }}>
                {doc.category}
              </span>
              <span style={{ display: "flex", alignItems: "center", gap: 5 }}>
                <span style={{ width: 6, height: 6, borderRadius: 3, background: status.color }} />
                <span className="mono" style={{ fontSize: 10.5, color: status.color }}>{status.label}</span>
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: "#56667A" }}>{doc.date}</span>
              <span style={{ fontSize: 11.5, color: doc.approvedBy === "Não identificado" ? "#FFC24D" : "#8FA0B3" }}>
                {doc.needsReview
                  ? "Aguardando revisão operacional"
                  : doc.approvedBy === "Não identificado"
                    ? "Pendente para aprovação"
                    : `Aprovado por: ${doc.approvedBy}`}
              </span>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            {/* Botões de Aprovação/Desaprovação (Perfil Usuário e Admin) */}
            {(user?.role === 'user' || user?.role === 'admin') && (
              <>
                {doc.approvedBy === "Não identificado" && (
                  <button
                    onClick={() => approveDocumentByUser(doc.id)}
                    disabled={doc.needsReview || (doc.hasNonConformity && !doc.nonConformityResolvedAt)}
                    title={doc.needsReview ? "Aguardando revisão operacional" : "Aprovar Revisão"}
                    style={{
                      display: "flex", alignItems: "center", gap: 6, textDecoration: "none",
                      background: (doc.needsReview || (doc.hasNonConformity && !doc.nonConformityResolvedAt)) ? "#1B2530" : "#2FD9A8",
                      border: "none",
                      color: (doc.needsReview || (doc.hasNonConformity && !doc.nonConformityResolvedAt)) ? "#56667A" : "#0A0E13",
                      borderRadius: 1, padding: "8px 12px", fontSize: 12, fontWeight: 600,
                      cursor: (doc.needsReview || (doc.hasNonConformity && !doc.nonConformityResolvedAt)) ? "not-allowed" : "pointer",
                      opacity: (doc.needsReview || (doc.hasNonConformity && !doc.nonConformityResolvedAt)) ? 0.65 : 1,
                    }}
                  >
                    <CheckCircle2 size={14} />
                    <span>{doc.needsReview ? "Aguardando revisão operacional" : "Aprovar Revisão"}</span>
                  </button>
                )}
                {!doc.needsReview && (
                  <button
                    onClick={() => disapproveDocumentByUser(doc.id)}
                    title="Desaprovar Revisão"
                    style={{
                      display: "flex", alignItems: "center", gap: 6, textDecoration: "none",
                      background: "#FF5D5D", border: "none", color: "#fff",
                      borderRadius: 1, padding: "8px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer"
                    }}
                  >
                    <XCircle size={14} />
                    <span>Desaprovar</span>
                  </button>
                )}
              </>
            )}

            {/* Botão Visualizado pelo Auditor (Perfil Auditor e Admin) */}
            {(user?.role === 'auditor' || user?.role === 'admin') && !doc.needsReview && doc.approvedBy !== "Não identificado" && !doc.auditorViewedAt && !(doc.hasNonConformity && !doc.nonConformityResolvedAt) && (
              <button
                onClick={() => markDocumentViewedByAuditor(doc.id)}
                title="Marcar como Visualizado"
                style={{
                  display: "flex", alignItems: "center", gap: 6, textDecoration: "none",
                  background: "#2FD9A8", border: "none", color: "#0A0E13",
                  borderRadius: 1, padding: "8px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer"
                }}
              >
                <CheckCircle2 size={14} />
                <span>Visualizado</span>
              </button>
            )}

            <a
              href={fileUrl}
              target="_blank"
              rel="noreferrer"
              title="Abrir em nova aba"
              style={{
                display: "flex", alignItems: "center", gap: 6, textDecoration: "none",
                background: "#1B2530", border: "1px solid #33445A", color: "#8FA0B3",
                borderRadius: 1, padding: "8px 12px", fontSize: 12,
              }}
            >
              <ExternalLink size={14} />
              <span>Nova aba</span>
            </a>
            <a
              href={fileUrl}
              download={originalFileName}
              title={`Baixar ${originalFileName} para abrir em outro aplicativo`}
              style={{
                display: "flex", alignItems: "center", gap: 6, textDecoration: "none",
                background: "#4FA3FF", border: "1px solid #4FA3FF", color: "#0A0E13",
                borderRadius: 1, padding: "8px 12px", fontSize: 12, fontWeight: 600,
              }}
            >
              <Download size={14} />
              <span>Baixar arquivo</span>
            </a>
            <button
              onClick={onClose}
              title="Fechar (Esc)"
              style={{
                background: "#1B2530", border: "1px solid #33445A", color: "#8FA0B3",
                borderRadius: 1, padding: 8, cursor: "pointer", display: "flex",
              }}
            >
              <X size={15} />
            </button>
          </div>
        </header>

        <div style={{ display: "flex", gap: 8, padding: "12px 20px 0", flexShrink: 0 }}>
          <TabButton active={tab === "pdf"} icon={FileText} onClick={() => setTab("pdf")}>{isXlsx ? "Planilha" : "Documento"}</TabButton>
          <TabButton active={tab === "text"} icon={AlignLeft} onClick={() => setTab("text")}>Texto extraído</TabButton>
        </div>

        <div style={{ flex: 1, minHeight: 0, padding: "12px 20px 20px", overflow: "hidden", display: "flex", flexDirection: "column" }}>
          <div className="document-viewer-stage" style={{ overflow: isXlsx && tab === "pdf" ? "hidden" : "auto" }}>
            {tab === "pdf" ? (
              isXlsx ? (
                <SpreadsheetPreview html={doc.contentHtml} />
              ) : isDocx ? (
                <iframe
                  key={`${doc.id}-office-preview`}
                  className="document-viewer"
                  src={previewUrl}
                  title={`Prévia PDF do documento ${doc.id}`}
                  style={{ background: "#101720" }}
                />
              ) : (
                <iframe
                  key={doc.id}
                  className="document-viewer"
                  src={fileUrl}
                  title={`Documento ${doc.id}`}
                />
              )
            ) : (
              <iframe
                key={`${doc.id}-text`}
                className="document-viewer"
                sandbox=""
                srcDoc={buildPreviewDoc(doc.contentHtml)}
                title={`Texto extraído de ${doc.id}`}
                style={{ background: "#101720" }}
              />
            )}
          </div>

          {revisions.length > 0 && (
            <div style={{ marginTop: 8, flexShrink: 0 }}>
              <button
                type="button"
                aria-expanded={showRevisions}
                onClick={() => setShowRevisions((visible) => !visible)}
                style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 0", border: 0, background: "transparent", color: "#56667A", cursor: "pointer", textAlign: "left" }}
              >
                <span className="mono" style={{ fontSize: 10, letterSpacing: "0.08em" }}>
                  HISTÓRICO DE REVISÕES · {revisions.length}
                </span>
                <ChevronDown size={13} style={{ transform: showRevisions ? "rotate(180deg)" : "none" }} />
              </button>
              {showRevisions && (
                <div style={{ maxHeight: "min(24vh, 180px)", overflowY: "auto", border: "1px solid #1E2836", borderRadius: 1 }}>
                  {revisions.map((r, i) => (
                    <div
                      key={i}
                      style={{
                        display: "flex", gap: 12, padding: "8px 12px", fontSize: 12,
                        borderTop: i === 0 ? "none" : "1px solid #1E2836",
                        background: i % 2 ? "rgba(26,38,51,0.42)" : "transparent",
                      }}
                    >
                      <span className="mono" style={{ color: "#56667A", flexShrink: 0, width: 80 }}>{r.data}</span>
                      <span className="mono" style={{ color: "#4FA3FF", flexShrink: 0, width: 52 }}>REV {r.rev}</span>
                      <span style={{ color: "#C4CEDA", minWidth: 0 }}>{r.motivo}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
