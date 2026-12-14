import { useState, useMemo, useContext, useEffect, useRef, useCallback } from "react";
import { Sparkles, Send, FileText, RotateCcw, AlertCircle } from "lucide-react";
import { DashboardContext } from "./DashboardContext";

const SUGGESTED_QUESTIONS = [
  "Quais serviços e escopos estão descritos no Catálogo de Serviços?",
  "Como funciona o controle de segurança física e acesso às instalações?",
  "Qual é o procedimento para tratamento de incidentes de segurança da informação?",
  "Quais são as diretrizes sobre proteção de dados pessoais?",
];

function renderFormattedText(text, docsById, onOpenDocument) {
  const lines = String(text || "").split("\n");

  const renderInline = (line, lineKey) => {
    // Divide por citações [ID] e trechos em negrito **...**
    const parts = line.split(/(\[[^[\]]{2,80}\]|\*\*[^*]+\*\*)/g);
    return parts.map((part, idx) => {
      if (part.startsWith("[") && part.endsWith("]")) {
        const refId = part.slice(1, -1).trim();
        const matchedDoc = docsById.get(refId.toLowerCase());
        if (matchedDoc) {
          return (
            <button
              key={`${lineKey}-cite-${idx}`}
              type="button"
              onClick={() => onOpenDocument(matchedDoc)}
              title={`Abrir ${matchedDoc.title}`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                margin: "0 2px",
                padding: "1px 6px",
                background: "rgba(79, 163, 255, 0.14)",
                border: "1px solid rgba(79, 163, 255, 0.4)",
                borderRadius: 1,
                color: "#4FA3FF",
                fontSize: "0.85em",
                fontWeight: 600,
                fontFamily: "'Oxanium', monospace",
                cursor: "pointer",
              }}
            >
              {matchedDoc.id}
            </button>
          );
        }
      }
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        return <strong key={`${lineKey}-b-${idx}`} style={{ color: "#E7ECF2" }}>{part.slice(2, -2)}</strong>;
      }
      return <span key={`${lineKey}-t-${idx}`}>{part}</span>;
    });
  };

  return lines.map((rawLine, idx) => {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      return <div key={`sp-${idx}`} style={{ height: 8 }} />;
    }
    const bulletMatch = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
    if (bulletMatch) {
      return (
        <div key={`li-${idx}`} style={{ display: "flex", gap: 8, marginBottom: 5, paddingLeft: 4 }}>
          <span style={{ color: "#FF8F3D", fontWeight: 700 }}>•</span>
          <div style={{ flex: 1 }}>{renderInline(bulletMatch[1], idx)}</div>
        </div>
      );
    }
    return (
      <p key={`p-${idx}`} style={{ margin: "0 0 6px", lineHeight: 1.6 }}>
        {renderInline(rawLine, idx)}
      </p>
    );
  });
}

export default function Assistant() {
  const { documents, setSelected, setHeaderActions } = useContext(DashboardContext);
  const [messages, setMessages] = useState([]);
  const [question, setQuestion] = useState("");
  const [isAsking, setIsAsking] = useState(false);
  const [statusInfo, setStatusInfo] = useState({ configured: true, model: "gemini-3.5-flash-lite" });
  const chatEndRef = useRef(null);
  const totalDocs = (documents || []).length;

  useEffect(() => {
    let active = true;
    fetch("/api/assistant/status")
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data) setStatusInfo(data);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const docsById = useMemo(() => {
    const map = new Map();
    for (const d of documents || []) {
      map.set(d.id.toLowerCase(), d);
    }
    return map;
  }, [documents]);

  const clearConversation = useCallback(() => {
    setMessages([]);
  }, []);

  useEffect(() => {
    setHeaderActions(
      messages.length > 0 ? (
        <button
          type="button"
          onClick={clearConversation}
          style={{
            display: "flex", alignItems: "center", gap: 6,
            background: "#1B2530", border: "1px solid #33445A", color: "#E7ECF2",
            borderRadius: 1, padding: "8px 12px", fontSize: 12, fontWeight: 600, cursor: "pointer",
          }}
        >
          <RotateCcw size={13} />
          <span>Nova Conversa</span>
        </button>
      ) : null
    );
    return () => setHeaderActions(null);
  }, [messages.length, clearConversation, setHeaderActions]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isAsking]);

  const submitQuestion = async (rawQuestion) => {
    const trimmed = String(rawQuestion || "").trim();
    if (!trimmed || isAsking || totalDocs === 0) return;

    const historyForApi = messages
      .filter((m) => !m.isError)
      .slice(-6)
      .map((m) => ({ role: m.role, text: m.text }));

    setMessages((prev) => [...prev, { role: "user", text: trimmed }]);
    setQuestion("");
    setIsAsking(true);

    try {
      const response = await fetch("/api/assistant/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: trimmed,
          history: historyForApi,
          documentIds: null,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || "Falha ao consultar o Assistente IA.");
      }

      setMessages((prev) => [
        ...prev,
        {
          role: "model",
          text: data.answer,
          citations: data.citations || [],
          scopedCount: data.scopedCount || totalDocs,
        },
      ]);
    } catch (error) {
      setMessages((prev) => [
        ...prev,
        {
          role: "model",
          text: error.message,
          isError: true,
          citations: [],
        },
      ]);
    } finally {
      setIsAsking(false);
    }
  };

  return (
    <div className="sgi-assistant-layout">
      <style>{`
        .sgi-assistant-layout {
          display: flex;
          flex-direction: column;
          height: calc(100dvh - 155px);
          min-height: 520px;
        }
      `}</style>

      {/* Chat Grounded em todos os Documentos Autorizados */}
      <section
        className="sgi-assistant-chat"
        style={{
          flex: 1,
          background: "#121821",
          border: "1px solid #1E2836",
          borderRadius: 1,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
        }}
      >
        {!statusInfo.configured && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              padding: "10px 16px",
              background: "rgba(255, 194, 77, 0.1)",
              borderBottom: "1px solid rgba(255, 194, 77, 0.3)",
              color: "#FFC24D",
              fontSize: 12,
            }}
          >
            <AlertCircle size={16} />
            <span>
              Configure a variável <code>GEMINI_API_KEY</code> no arquivo <code>.env</code> do servidor e reinicie a API para habilitar as respostas do Gemini.
            </span>
          </div>
        )}

        <div style={{ flex: 1, overflowY: "auto", padding: "20px", display: "flex", flexDirection: "column", gap: 16 }}>
          {messages.length === 0 ? (
            <div style={{ margin: "auto", maxWidth: 620, textAlign: "center", padding: "1.5rem" }}>
              <div
                style={{
                  width: 48,
                  height: 48,
                  margin: "0 auto 14px",
                  background: "rgba(255, 143, 61, 0.12)",
                  border: "1px solid rgba(255, 143, 61, 0.35)",
                  borderRadius: 1,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Sparkles size={22} color="#FF8F3D" />
              </div>
              <h3 style={{ margin: "0 0 8px", fontSize: 18, color: "#E7ECF2" }}>
                Assistente Documental SGI (Gemini)
              </h3>
              <p style={{ margin: "0 0 20px", fontSize: 13, color: "#8FA0B3", lineHeight: 1.5 }}>
                Faça perguntas sobre procedimentos, políticas, instruções de trabalho, registros ou catálogos.
                Todas as <strong>{totalDocs} fontes autorizadas do SGI</strong> são analisadas automaticamente, com citações diretas para os documentos originais.
              </p>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(240px, 1fr))", gap: 10, textAlign: "left" }}>
                {SUGGESTED_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    disabled={isAsking || totalDocs === 0}
                    onClick={() => submitQuestion(q)}
                    style={{
                      background: "#0A0E13",
                      border: "1px solid #1E2836",
                      borderRadius: 1,
                      padding: "12px",
                      color: "#C4CEDA",
                      fontSize: 12,
                      lineHeight: 1.4,
                      textAlign: "left",
                      cursor: totalDocs === 0 ? "not-allowed" : "pointer",
                    }}
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            messages.map((msg, index) => (
              <div
                key={index}
                style={{
                  alignSelf: msg.role === "user" ? "flex-end" : "stretch",
                  maxWidth: msg.role === "user" ? "78%" : "100%",
                  background: msg.role === "user"
                    ? "#1B2530"
                    : msg.isError
                      ? "rgba(255, 93, 93, 0.08)"
                      : "#0D1218",
                  border: `1px solid ${
                    msg.role === "user"
                      ? "#33445A"
                      : msg.isError
                        ? "rgba(255, 93, 93, 0.35)"
                        : "#1E2836"
                  }`,
                  borderRadius: 1,
                  padding: "14px 16px",
                  color: msg.isError ? "#FF5D5D" : "#D5DEE8",
                  fontSize: 13.5,
                }}
              >
                {msg.role === "model" && (
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, fontSize: 11, color: "#FF8F3D", fontWeight: 700 }}>
                    <Sparkles size={13} />
                    <span>ASSISTENTE SGI</span>
                  </div>
                )}

                {msg.role === "user" ? (
                  <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.5 }}>{msg.text}</div>
                ) : (
                  <div>{renderFormattedText(msg.text, docsById, setSelected)}</div>
                )}

                {msg.citations?.length > 0 && (
                  <div style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid #1E2836" }}>
                    <div className="mono" style={{ fontSize: 10, color: "#8FA0B3", letterSpacing: "0.08em", marginBottom: 8 }}>
                      FONTES CITADAS ({msg.citations.length})
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {msg.citations.map((cite) => {
                        const fullDoc = docsById.get(cite.id.toLowerCase());
                        return (
                          <button
                            key={cite.id}
                            type="button"
                            onClick={() => fullDoc && setSelected(fullDoc)}
                            title={cite.excerpt || cite.title}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              background: "#121821",
                              border: "1px solid #2A3747",
                              borderRadius: 1,
                              padding: "6px 10px",
                              color: "#E7ECF2",
                              fontSize: 11.5,
                              cursor: fullDoc ? "pointer" : "default",
                            }}
                          >
                            <FileText size={13} color="#4FA3FF" />
                            <strong style={{ color: "#4FA3FF" }}>{cite.id}</strong>
                            {cite.id !== cite.title && (
                              <span style={{ color: "#8FA0B3", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                {cite.title}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            ))
          )}

          {isAsking && (
            <div
              style={{
                background: "#0D1218",
                border: "1px solid #1E2836",
                borderRadius: 1,
                padding: "14px 16px",
                color: "#8FA0B3",
                fontSize: 13,
                display: "flex",
                alignItems: "center",
                gap: 8,
              }}
            >
              <Sparkles size={14} color="#FF8F3D" />
              <span>Consultando os documentos selecionados do SGI...</span>
            </div>
          )}
          <div ref={chatEndRef} />
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submitQuestion(question);
          }}
          style={{
            padding: "12px 16px",
            borderTop: "1px solid #1E2836",
            background: "#0D1218",
            display: "flex",
            gap: 10,
            alignItems: "center",
          }}
        >
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            disabled={isAsking || totalDocs === 0}
            placeholder={
              totalDocs === 0
                ? "Nenhum documento disponível para consulta..."
                : `Pergunte sobre os ${totalDocs} documentos do SGI...`
            }
            maxLength={2000}
            style={{
              flex: 1,
              background: "#121821",
              border: "1px solid #2A3747",
              borderRadius: 1,
              padding: "11px 14px",
              color: "#E7ECF2",
              fontSize: 13.5,
              fontFamily: "'Oxanium', sans-serif",
              outline: "none",
            }}
          />
          <button
            type="submit"
            disabled={isAsking || !question.trim() || totalDocs === 0}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              background: "#FF8F3D",
              border: "none",
              borderRadius: 1,
              padding: "11px 18px",
              color: "#1A1006",
              fontSize: 13,
              fontWeight: 700,
              cursor: isAsking || !question.trim() || totalDocs === 0 ? "not-allowed" : "pointer",
              opacity: isAsking || !question.trim() || totalDocs === 0 ? 0.5 : 1,
            }}
          >
            <Send size={15} />
            <span>Perguntar</span>
          </button>
        </form>
      </section>
    </div>
  );
}
