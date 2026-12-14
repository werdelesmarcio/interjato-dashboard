import { useState, useMemo, useContext, useEffect, useCallback } from "react";
import { Search, CheckCircle2, FileText, Flame, Zap, HeartPulse, WifiOff, Activity, Radar, Gauge, ListChecks, Database, ScrollText, RefreshCw, Upload, X, LockKeyhole } from "lucide-react";
import { DashboardContext } from './DashboardContext';

// Ícones e funções utilitárias necessárias para este componente
const ICONS = { Flame, Zap, HeartPulse, WifiOff, Activity, Radar, Gauge, FileText, ListChecks, Database, ScrollText };

const CATEGORY_ACCENT = {
  "Continuidade": "#FF8F3D", "Capacidade": "#4FA3FF", "Instrução de Trabalho": "#B892FF",
  "Política": "#FF5D5D", "Procedimento": "#cb1414", "Declaração de Aplicabilidade": "#2FD9A8",
  "Registros": "#F472B6", "Outros": "#38BDF8",
};

const CATEGORY_ORDER = [
  "Continuidade", "Capacidade", "Instrução de Trabalho", "Política",
  "Procedimento", "Declaração de Aplicabilidade", "Registros", "Manual", "Outros",
];

const getCardName = (doc) => {
  const base = (doc.sourceFile || "").split(/[\\/]/).pop() || "";
  return base.replace(/\.[^.]+$/, "").trim() || doc.title;
};

const getAccent = (category) => CATEGORY_ACCENT[category] || "#8FA0B3";
const parseDate = (dateStr) => {
    if (!dateStr) return new Date(0);
    const [day, month, year] = dateStr.split("/").map(Number);
    return new Date(year, month - 1, day);
};
const monthsSince = (dateStr) => {
    const then = parseDate(dateStr);
    const now = new Date();
    return (now.getFullYear() - then.getFullYear()) * 12 + (now.getMonth() - then.getMonth());
};
const reviewStatus = (dateStr) => {
    const m = monthsSince(dateStr);
    if (m < 8) return { label: "Em dia", color: "#2FD9A8" };
    if (m < 12) return { label: "Revisão próxima", color: "#FFC24D" };
    return { label: "Revisão atrasada", color: "#FF5D5D" };
};

const getDocumentStatus = (doc) => {
  // Se tem não-conformidade aguardando ajustes
  if (doc.hasNonConformity && !doc.nonConformityResolvedAt) {
    return {
      label: "Aguardando ajustes de Não-Conformidade",
      color: "#FFC24D",
      borderColor: "#FFC24D"
    };
  }

  // Se está aguardando revisão operacional
  if (doc.needsReview) {
    return {
      label: "Aguardando revisão",
      color: "#FF8F3D",
      borderColor: "#1E2836"
    };
  }

  // Se está aguardando aprovação do usuário
  if (doc.approvedBy === "Não identificado") {
    return {
      label: "Aguardando Aprovação",
      color: "#FFC24D",
      borderColor: "#FFC24D"
    };
  }

  // Se está aguardando vistas do auditor
  if (!doc.auditorViewedAt) {
    return {
      label: "Aguardando Vistas do Auditor",
      color: "#4FA3FF",
      borderColor: "#4FA3FF"
    };
  }

  // Se foi visto e aprovado pelo auditor
  return {
    label: "Aprovado para a ISO",
    color: "#2FD9A8",
    borderColor: "#2FD9A8"
  };
};

const UPLOAD_FOLDERS = [
  { value: "ITs", label: "ITs — Instruções de Trabalho" },
  { value: "PGs", label: "PGs — Procedimentos" },
  { value: "POLs", label: "POLs — Políticas" },
  { value: "REGs", label: "REGs — Registros" },
  { value: "MSGSI, SoA", label: "MSGSI, SoA — Manual e SoA" },
  { value: "Outros", label: "Outros — Documentos Gerais" },
];

const CODE_UPLOAD_PATTERN = /(?:^|[^A-Za-z0-9])((?:POL|PG|IT|REG)(?:[-\s_])?\d{2,})(?=$|[^A-Za-z0-9])/i;
const MSGSI_SOA_UPLOAD_PATTERN = /(?:^|[^A-Za-z0-9])(MSGSI|SOA)(?=$|[^A-Za-z0-9])/i;

const inferUploadFolder = (fileName) => {
  const normalized = String(fileName || "").normalize("NFC").trim();
  const stem = normalized.replace(/\.[^.]+$/, "");
  const codeMatch = stem.match(CODE_UPLOAD_PATTERN);
  if (codeMatch?.[1]) {
    const prefix = codeMatch[1].toUpperCase().replace(/[^A-Z]/g, "");
    return {
      IT: "ITs",
      PG: "PGs",
      POL: "POLs",
      REG: "REGs",
    }[prefix] || "Outros";
  }
  if (MSGSI_SOA_UPLOAD_PATTERN.test(stem)) return "MSGSI, SoA";
  return "Outros";
};

export default function Documents() {
  const { documents, user, setSelected, markDocumentViewedByAuditor, toggleRead, setNcDocument, refreshAllData, setHeaderActions } = useContext(DashboardContext);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("Todos");
  const [isReimporting, setIsReimporting] = useState(false);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [uploadQueue, setUploadQueue] = useState([]);
  const [isUploading, setIsUploading] = useState(false);
  const [accessGroups, setAccessGroups] = useState([]);
  const [accessEditing, setAccessEditing] = useState(null);
  const [accessMode, setAccessMode] = useState('all');
  const [accessGroupIds, setAccessGroupIds] = useState([]);
  const [uploadAccessMode, setUploadAccessMode] = useState('all');
  const [uploadAccessGroupIds, setUploadAccessGroupIds] = useState([]);

  useEffect(() => {
    if (user?.role !== 'admin') return;
    fetch('/api/access-groups')
      .then(async (response) => {
        const data = await response.json().catch(() => []);
        if (!response.ok) throw new Error(data.message || 'Não foi possível carregar os grupos de acesso.');
        setAccessGroups(data);
      })
      .catch((error) => console.error('Falha ao carregar grupos de acesso:', error));
  }, [user?.role]);

  const openAccessEditor = (document, event) => {
    event.stopPropagation();
    setAccessEditing(document);
    setAccessMode(document.accessMode || 'all');
    setAccessGroupIds(document.accessGroupIds || []);
  };

  const saveAccessSettings = async (event) => {
    event.preventDefault();
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(accessEditing.id)}/access`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accessMode, groupIds: accessGroupIds }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || 'Não foi possível salvar as permissões.');
      setAccessEditing(null);
      await refreshAllData();
    } catch (error) {
      alert(error.message);
    }
  };

  const availableCategories = useMemo(() => {
    const existingCategories = new Set((documents || []).map((doc) => doc.category).filter(Boolean));
    const ordered = CATEGORY_ORDER.filter((category) => existingCategories.has(category));
    const additional = [...existingCategories]
      .filter((category) => !CATEGORY_ORDER.includes(category))
      .sort((a, b) => a.localeCompare(b));
    return ["Todos", ...ordered, ...additional];
  }, [documents]);

  useEffect(() => {
    if (!availableCategories.includes(categoryFilter)) setCategoryFilter("Todos");
  }, [availableCategories, categoryFilter]);

  const handleSelectFiles = (fileList) => {
    const selected = Array.from(fileList || []).filter((f) => /\.(pdf|docx|xlsx)$/i.test(f.name));
    const items = selected.map((file) => {
      const normalizedName = file.name.normalize("NFC").replace(/\s+/g, " ").trim();
      const folder = inferUploadFolder(normalizedName);
      const targetSource = `${folder}/${normalizedName}`;
      const willReplace = (documents || []).some(
        (d) => (d.sourceFile || "").replace(/\\/g, "/").normalize("NFC") === targetSource
      );
      return {
        file,
        folder,
        willReplace,
        status: "pending",
        message: "",
      };
    });
    setUploadQueue(items);
  };

  const handleUploadSubmit = async (e) => {
    e.preventDefault();
    if (uploadQueue.length === 0 || isUploading || uploadQueue.some((item) => !item.folder) || (uploadAccessMode === 'groups' && uploadAccessGroupIds.length === 0)) return;
    setIsUploading(true);

    let anySuccess = false;
    for (let i = 0; i < uploadQueue.length; i++) {
      const item = uploadQueue[i];
      setUploadQueue((prev) =>
        prev.map((entry, idx) => (idx === i ? { ...entry, status: "uploading", message: "Enviando..." } : entry))
      );

      try {
        const response = await fetch("/api/documents/upload", {
          method: "POST",
          headers: {
            "X-Target-Folder": item.folder,
            "X-File-Name": encodeURIComponent(item.file.name),
            "X-Access-Mode": uploadAccessMode,
            "X-Access-Group-Ids": JSON.stringify(uploadAccessGroupIds),
            "Content-Type": item.file.type || "application/octet-stream",
          },
          body: item.file,
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          throw new Error(data.message || "Falha ao enviar arquivo.");
        }
        anySuccess = true;
        setUploadQueue((prev) =>
          prev.map((entry, idx) =>
            idx === i
              ? {
                  ...entry,
                  status: "done",
                  message: data.autoApproved
                    ? `${data.replaced ? "Substituído" : "Adicionado"} — revisado e aprovado via assinatura eletrônica (${data.approvedBy})`
                    : `${data.replaced ? "Substituído" : "Adicionado"} com sucesso (aguardando revisão)`,
                }
              : entry
          )
        );
      } catch (err) {
        setUploadQueue((prev) =>
          prev.map((entry, idx) => (idx === i ? { ...entry, status: "error", message: err.message } : entry))
        );
      }
    }

    if (anySuccess) {
      await refreshAllData();
    }
    setIsUploading(false);
  };

  const openUploadModal = useCallback(() => {
    setUploadQueue([]);
    setShowUploadModal(true);
  }, []);

  const handleReimport = useCallback(async () => {
    setIsReimporting(true);
    try {
      const response = await fetch('/api/reimport', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.message || 'Erro ao reimportar documentos.');
      await refreshAllData();
      alert(`✓ Catálogo reimportado (${data.documents?.length || 0} documentos).`);
    } catch (error) {
      alert(`Erro: ${error.message}`);
    } finally {
      setIsReimporting(false);
    }
  }, [refreshAllData]);

  useEffect(() => {
    if (user?.role !== 'admin') {
      setHeaderActions(null);
      return undefined;
    }

    setHeaderActions(
      <div className="sgi-page-header-actions" style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap', flex: '0 1 auto', minWidth: 0 }}>
        <button
          onClick={openUploadModal}
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            background: '#FF8F3D', border: 'none', color: '#1A1006',
            borderRadius: 1, padding: '8px 14px', fontSize: 12, fontWeight: 600,
            cursor: 'pointer', whiteSpace: 'nowrap',
          }}
        >
          <Upload size={14} />
          <span>Enviar Documentos</span>
        </button>
        <button
          onClick={handleReimport}
          disabled={isReimporting}
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            background: '#1B2530', border: '1px solid #33445A', color: '#E7ECF2',
            borderRadius: 1, padding: '8px 14px', fontSize: 12, fontWeight: 600,
            cursor: isReimporting ? 'not-allowed' : 'pointer', opacity: isReimporting ? 0.6 : 1,
            whiteSpace: 'nowrap',
          }}
        >
          <RefreshCw size={14} />
          <span>{isReimporting ? 'Reimportando...' : 'Reimportar Documentos'}</span>
        </button>
      </div>
    );

    return () => setHeaderActions(null);
  }, [user?.role, isReimporting, openUploadModal, handleReimport, setHeaderActions]);

  const filtered = useMemo(() => {
    // Adiciona uma verificação para garantir que documents não seja nulo ou indefinido
    if (!documents) return [];
    
    const q = query.trim().toLowerCase();
    return documents.filter((p) => {
      if (categoryFilter !== "Todos" && p.category !== categoryFilter) return false;
      if (!q) return true;
      const searchableText = `${p.id} ${p.title} ${getCardName(p)}`.toLowerCase();
      return searchableText.includes(q);
    });
  }, [documents, query, categoryFilter]);

  const groupedDocuments = useMemo(() => {
    const groups = filtered.reduce((acc, doc) => {
      const category = doc.category || 'Outros';
      if (!acc[category]) acc[category] = [];
      acc[category].push(doc);
      return acc;
    }, {});
    return Object.entries(groups).sort(([a], [b]) => {
      const ia = CATEGORY_ORDER.indexOf(a);
      const ib = CATEGORY_ORDER.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }, [filtered]);

  const uploadSubmitDisabled = isUploading || uploadQueue.length === 0 || uploadQueue.some((item) => !item.folder)
    || (uploadAccessMode === 'groups' && uploadAccessGroupIds.length === 0);

  // Adiciona um estado de carregamento ou mensagem de "nenhum documento"
  if (!documents) {
    return <div>Carregando documentos...</div>;
  }

  return (
    <div>
      <div style={{ display: "flex", gap: 10, marginBottom: 20, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ position: "relative", width: "160px", maxWidth: "100%" }}>
          <Search size={15} color="#56667A" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)" }} />
          <input
            className="dashboard-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Buscar..."
            style={{
              width: "100%", background: "#121821", border: "1px solid #1E2836", borderRadius: 1,
              padding: "10px 12px 10px 36px", color: "#E7ECF2", fontSize: 12, outline: "none",
            }}
          />
        </div>
        {availableCategories.map((c) => (
          <button
            key={c}
            className="filter-chip light-theme-control"
            onClick={() => setCategoryFilter(categoryFilter === c ? "Todos" : c)}
            style={{
              background: categoryFilter === c ? "#1B2530" : "transparent",
              border: `1px solid ${categoryFilter === c ? "#33445A" : "#1E2836"}`,
              color: categoryFilter === c ? "#E7ECF2" : "#8FA0B3",
              borderRadius: 1, padding: "8px 16px", fontSize: 11, cursor: "pointer", fontWeight: 500,
            }}
          >
            {c}
          </button>
        ))}
        <span className="mono" style={{ fontSize: 12, color: "#56667A", marginLeft: "auto" }}>{filtered.length} resultado{filtered.length !== 1 ? "s" : ""}</span>
      </div>

      <div>
        {groupedDocuments.map(([category, plans]) => (
          <section key={category} style={{ marginBottom: '2.5rem' }}>
            <h3 className="mono" style={{ fontSize: 13, color: '#8FA0B3', letterSpacing: '0.08em', marginBottom: 14, paddingBottom: 10, borderBottom: '1px solid #1E2836' }}>
              {category}
            </h3>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 12 }}>
              {plans.map((plan) => {
                const Icon = ICONS[plan.icon] || FileText;
                const status = reviewStatus(plan.date);
                const accent = getAccent(plan.category);
                const cardName = getCardName(plan);
                return (
                  <div
                    key={plan.id}
                    className="plan-card"
                    onClick={() => setSelected(plan)}
                    style={{
                      background: "#121821", 
                      border: `2px solid ${getDocumentStatus(plan).borderColor}`, 
                      borderRadius: 1,
                      padding: "16px", cursor: "pointer", transition: "all 0.12s ease", display: "flex", flexDirection: "column", gap: 12,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                      <div style={{ width: 34, height: 34, borderRadius: 1, background: `${accent}1F`, display: "flex", alignItems: "center", justifyContent: "center" }}>
                        <Icon size={17} color={accent} />
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ width: 6, height: 6, borderRadius: 3, background: status.color }} />
                        <span className="mono" style={{ fontSize: 10.5, color: status.color }}>{status.label}</span>
                      </div>
                    </div>
                    <div>
                      <div className="mono" style={{ fontSize: 11, color: accent, marginBottom: 4, fontWeight: 600 }}>
                        {plan.id === cardName ? `REV ${plan.rev}` : `${plan.id} · REV ${plan.rev}`}
                      </div>
                      <div className="plan-title" style={{ fontSize: 14.5, fontWeight: 600, lineHeight: 1.3, color: "#E7ECF2" }}>{cardName}</div>
                      {plan.needsReview ? (
                        <div className="plan-needs-review" style={{ marginTop: 8, color: "#FFC24D", fontSize: 11.5, lineHeight: 1.35 }}>
                          Documento alterado. Este arquivo precisa ser revisado.
                        </div>
                      ) : plan.auditorViewedAt ? (
                        <div className="plan-needs-review" style={{ marginTop: 8, color: "#2FD9A8", fontSize: 11.5, lineHeight: 1.35 }}>
                          Este documento foi aprovado pelo Auditor
                        </div>
                      ) : null}
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: 'center', justifyContent: 'space-between' }}>
                      <span className="plan-category" style={{ fontSize: 9.5, padding: "2px 6px", borderRadius: 1, background: `${accent}1F`, color: accent }}>
                        {plan.category}
                      </span>
                      {user.role === 'admin' && (
                        <button
                          type="button"
                          onClick={(event) => openAccessEditor(plan, event)}
                          title="Configurar quem pode acessar este documento"
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: 'transparent', border: '1px solid #33445A', borderRadius: 1, color: plan.accessMode === 'groups' ? '#FFC24D' : '#8FA0B3', padding: '4px 7px', fontSize: 10, cursor: 'pointer' }}
                        >
                          <LockKeyhole size={12} />
                          {plan.accessMode === 'groups' ? 'Acesso restrito' : 'Todos os usuários'}
                        </button>
                      )}
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "auto", paddingTop: 8, borderTop: "1px solid #1E2836" }}>
                      <div>
                        <div className="plan-approved-by" style={{ fontSize: 11.5, color: getDocumentStatus(plan).color, fontWeight: 600 }}>
                          {getDocumentStatus(plan).label}
                        </div>
                        <div className="mono" style={{ fontSize: 10.5, color: "#56667A" }}>{plan.date}</div>
                      </div>
                      {(user.role === 'operador' || user.role === 'operator' || user.role === 'admin') && (
                        <button
                          onClick={(e) => toggleRead(plan.id, e)}
                          title={plan.needsReview ? "Marcar como revisado" : "Desmarcar revisão"}
                          className="plan-toggle-read"
                          style={{
                            display: "flex", alignItems: "center", gap: 4, background: "none", border: "none", cursor: "pointer",
                            color: plan.needsReview ? "#56667A" : "#2FD9A8", fontSize: 11, padding: 4,
                          }}
                        >
                          <CheckCircle2 size={15} fill={plan.needsReview ? "none" : "#2FD9A8"} color={plan.needsReview ? "#56667A" : "#0A0E13"} strokeWidth={plan.needsReview ? 1.6 : 0} />
                          <span>Revisado</span>
                        </button>
                      )}
                    </div>
                    {(user.role === 'auditor' || user.role === 'admin') && (() => {
                      const canAuditorView = !plan.needsReview && plan.approvedBy !== "Não identificado" && !plan.auditorViewedAt && !(plan.hasNonConformity && !plan.nonConformityResolvedAt);
                      return (
                        <div style={{ display: "flex", gap: 8, marginTop: 10, paddingTop: 10, borderTop: "1px solid #1E2836" }}>
                          <button
                            onClick={(e) => canAuditorView ? markDocumentViewedByAuditor(plan.id, e) : e.stopPropagation()}
                            disabled={!canAuditorView}
                            className="filter-chip light-theme-control"
                            style={{
                              flex: 1, background: "#1B2530", border: "1px solid #33445A",
                              color: canAuditorView ? "#2FD9A8" : "#56667A",
                              borderRadius: 1, padding: "6px 10px", fontSize: 11,
                              cursor: canAuditorView ? "pointer" : "not-allowed",
                              fontWeight: 600, opacity: canAuditorView ? 1 : 0.6,
                            }}
                          >
                            {plan.auditorViewedAt ? "Já visto pelo Auditor" : "Visualizado pelo Auditor"}
                          </button>
                          <button
                            onClick={(e) => { e.stopPropagation(); setNcDocument(plan); }}
                            className="filter-chip light-theme-control"
                            style={{
                              flex: 1, background: "rgba(255,93,93,0.1)", border: "1px solid rgba(255,93,93,0.3)", color: "#FF5D5D",
                              borderRadius: 1, padding: "6px 10px", fontSize: 11, cursor: "pointer", fontWeight: 600,
                            }}
                          >
                            Registrar Não-Conformidade
                          </button>
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          </section>
        ))}
        {filtered.length === 0 && (
          <div style={{ gridColumn: "1/-1", textAlign: "center", padding: "3rem 0", color: "#56667A" }}>
            Nenhum documento encontrado para essa busca.
          </div>
        )}
      </div>

      {accessEditing && (
        <div
          onClick={() => setAccessEditing(null)}
          style={{ position: 'fixed', inset: 0, background: 'rgba(4,6,9,0.82)', zIndex: 1100, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '1.5rem' }}
        >
          <form
            onSubmit={saveAccessSettings}
            onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(520px, 100%)', background: '#121821', border: '1px solid #1E2836', borderRadius: 1, padding: 22, color: '#E7ECF2' }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 18 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 17 }}>Acesso ao documento</h2>
                <p style={{ margin: '5px 0 0', color: '#8FA0B3', fontSize: 12 }}>{accessEditing.id} · {accessEditing.title}</p>
              </div>
              <button type="button" onClick={() => setAccessEditing(null)} aria-label="Fechar" style={{ background: 'none', border: 'none', color: '#8FA0B3', cursor: 'pointer' }}><X size={18} /></button>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '10px 12px', border: '1px solid #33445A', borderRadius: 1, marginBottom: 9, cursor: 'pointer' }}>
              <input type="radio" name="document-access-mode" checked={accessMode === 'all'} onChange={() => setAccessMode('all')} />
              <span>Todos os usuários autenticados</span>
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '10px 12px', border: '1px solid #33445A', borderRadius: 1, marginBottom: 12, cursor: 'pointer' }}>
              <input type="radio" name="document-access-mode" checked={accessMode === 'groups'} onChange={() => setAccessMode('groups')} />
              <span>Apenas grupos selecionados</span>
            </label>

            {accessMode === 'groups' && (
              <fieldset style={{ display: 'flex', flexDirection: 'column', gap: 10, border: '1px solid #33445A', borderRadius: 1, padding: 12, margin: '0 0 18px' }}>
                <legend style={{ padding: '0 5px', fontSize: 11, color: '#8FA0B3' }}>Grupos autorizados</legend>
                {accessGroups.length === 0 ? <span style={{ fontSize: 12, color: '#FFC24D' }}>Cadastre grupos na página Usuários antes de restringir documentos.</span> : accessGroups.map((group) => (
                  <label key={group.id} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={accessGroupIds.includes(group.id)}
                      onChange={() => setAccessGroupIds((current) => current.includes(group.id)
                        ? current.filter((id) => id !== group.id)
                        : [...current, group.id])}
                    />
                    {group.name}
                  </label>
                ))}
              </fieldset>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" onClick={() => setAccessEditing(null)} style={{ background: '#1B2530', border: '1px solid #33445A', borderRadius: 1, color: '#8FA0B3', padding: '8px 12px', cursor: 'pointer' }}>Cancelar</button>
              <button type="submit" disabled={accessMode === 'groups' && accessGroupIds.length === 0} style={{ background: '#FF8F3D', border: 'none', borderRadius: 1, color: '#1A1006', padding: '8px 14px', fontWeight: 600, cursor: 'pointer', opacity: accessMode === 'groups' && accessGroupIds.length === 0 ? 0.5 : 1 }}>Salvar permissões</button>
            </div>
          </form>
        </div>
      )}

      {showUploadModal && (
        <div
          onClick={() => !isUploading && setShowUploadModal(false)}
          style={{
            position: "fixed", inset: 0, background: "rgba(4,6,9,0.82)", zIndex: 1000,
            display: "flex", alignItems: "center", justifyContent: "center", padding: "1.5rem",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: "min(680px, 100%)", maxHeight: "85vh", overflowY: "auto",
              background: "#121821", border: "1px solid #1E2836", borderRadius: 1,
              padding: "24px", boxShadow: "0 20px 40px rgba(0,0,0,0.55)",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <div>
                <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: "#E7ECF2" }}>Enviar ou Atualizar Documentos</h2>
                <p style={{ margin: "4px 0 0", fontSize: 12, color: "#8FA0B3" }}>
                  Selecione arquivos PDF, DOCX ou XLSX (máx. 20 MB cada). Documentos com assinatura eletrônica válida já entram como revisados e aprovados; os demais ficam pendentes de revisão.
                </p>
              </div>
              <button
                type="button"
                disabled={isUploading}
                onClick={() => setShowUploadModal(false)}
                style={{ background: "none", border: "none", color: "#8FA0B3", cursor: "pointer", padding: 4 }}
              >
                <X size={20} />
              </button>
            </div>

            <form onSubmit={handleUploadSubmit}>
              <label
                style={{
                  display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
                  gap: 8, padding: "20px", borderRadius: 1, border: "1px dashed #33445A",
                  background: "#0A0E13", color: "#8FA0B3", cursor: isUploading ? "not-allowed" : "pointer",
                  marginBottom: 16, fontSize: 13, textAlign: "center",
                }}
              >
                <Upload size={20} color="#FF8F3D" />
                <span>Clique para selecionar um ou mais arquivos (.pdf, .docx ou .xlsx)</span>
                <input
                  type="file"
                  accept=".pdf,.docx,.xlsx"
                  multiple
                  disabled={isUploading}
                  onChange={(e) => handleSelectFiles(e.target.files)}
                  style={{ display: "none" }}
                />
              </label>

              <fieldset style={{ display: 'flex', flexDirection: 'column', gap: 10, border: '1px solid #33445A', borderRadius: 1, padding: 12, margin: '0 0 16px' }}>
                <legend style={{ padding: '0 5px', fontSize: 11, color: '#8FA0B3' }}>Quem poderá acessar os arquivos enviados?</legend>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                  <input type="radio" name="upload-access-mode" checked={uploadAccessMode === 'all'} onChange={() => setUploadAccessMode('all')} disabled={isUploading} />
                  Todos os usuários autenticados
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, cursor: 'pointer' }}>
                  <input type="radio" name="upload-access-mode" checked={uploadAccessMode === 'groups'} onChange={() => setUploadAccessMode('groups')} disabled={isUploading} />
                  Apenas grupos selecionados
                </label>
                {uploadAccessMode === 'groups' && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px', paddingLeft: 24 }}>
                    {accessGroups.length === 0 ? <span style={{ fontSize: 11, color: '#FFC24D' }}>Cadastre grupos na página Usuários antes de restringir os arquivos.</span> : accessGroups.map((group) => (
                      <label key={group.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={uploadAccessGroupIds.includes(group.id)}
                          onChange={() => setUploadAccessGroupIds((current) => current.includes(group.id)
                            ? current.filter((id) => id !== group.id)
                            : [...current, group.id])}
                          disabled={isUploading}
                        />
                        {group.name}
                      </label>
                    ))}
                  </div>
                )}
                <small style={{ color: '#56667A', fontSize: 10 }}>A política escolhida vale para todos os arquivos deste envio e também atualiza o acesso ao substituir um documento.</small>
              </fieldset>

              {uploadQueue.length > 0 && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 18 }}>
                  {uploadQueue.map((item, idx) => (
                    <div
                      key={`${item.file.name}-${idx}`}
                      style={{
                        background: "#0D1218", border: "1px solid #1E2836", borderRadius: 1,
                        padding: "10px 12px", display: "flex", flexDirection: "column", gap: 8,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ fontSize: 13, fontWeight: 600, color: "#E7ECF2", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {item.file.name}
                          </div>
                          <div style={{ fontSize: 11, color: item.willReplace ? "#FFC24D" : "#2FD9A8", marginTop: 2 }}>
                            {item.willReplace ? "Substituirá arquivo existente nesta pasta" : "Novo arquivo na pasta selecionada"} · {(item.file.size / 1024).toFixed(0)} KB
                          </div>
                        </div>
                        <span style={{ color: item.folder ? "#8FA0B3" : "#FF5D5D", fontSize: 11, textAlign: "right" }}>
                          Destino: {UPLOAD_FOLDERS.find((folder) => folder.value === item.folder)?.label || "Tipo não identificado"}
                        </span>
                      </div>
                      {item.message && (
                        <div
                          style={{
                            fontSize: 11.5, fontWeight: 600,
                            color: item.status === "done" ? "#2FD9A8" : item.status === "error" ? "#FF5D5D" : "#4FA3FF",
                          }}
                        >
                          {item.message}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 10 }}>
                <button
                  type="button"
                  disabled={isUploading}
                  onClick={() => setShowUploadModal(false)}
                  style={{
                    background: "#1B2530", border: "1px solid #33445A", color: "#8FA0B3",
                    borderRadius: 1, padding: "9px 16px", fontSize: 12.5, fontWeight: 600, cursor: "pointer",
                  }}
                >
                  Fechar
                </button>
                <button
                  type="submit"
                  disabled={uploadSubmitDisabled}
                  style={{
                    background: "#FF8F3D", border: "none", color: "#1A1006",
                    borderRadius: 1, padding: "9px 18px", fontSize: 12.5, fontWeight: 600,
                    cursor: uploadSubmitDisabled ? "not-allowed" : "pointer",
                    opacity: uploadSubmitDisabled ? 0.5 : 1,
                  }}
                >
                  {isUploading ? "Enviando..." : `Enviar ${uploadQueue.length || ""} arquivo(s)`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
