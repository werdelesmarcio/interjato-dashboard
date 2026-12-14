import { useState, useEffect, useCallback } from "react";
import { Link, Outlet, useLocation } from 'react-router-dom';
import DocumentViewer from './DocumentViewer';
import { DashboardContext } from './DashboardContext';
import {
  LogOut, AlertTriangle, User, Users,
  LayoutDashboard, BookOpen, GanttChartSquare, Menu, X, Sparkles
} from "lucide-react";

const parseDate = (dateStr) => {
  if (!dateStr) return new Date(0);
  const [day, month, year] = dateStr.split("/").map(Number);
  return new Date(year, month - 1, day);
};
const reviewStatus = (dateStr) => {
  const then = parseDate(dateStr);
  const now = new Date();
  const months = (now.getFullYear() - then.getFullYear()) * 12 + (now.getMonth() - then.getMonth());
  if (months < 8) return { label: "Em dia" };
  if (months < 12) return { label: "Revisão próxima" };
  return { label: "Revisão atrasada" };
};

const roleLabels = {
  admin: "Administrador",
  auditor: "Auditor",
  operador: "Operador",
  operator: "Operador",
  user: "Usuário",
  leitor: "Leitor",
};

const NavLink = ({ to, icon: Icon, children }) => {
  const location = useLocation();
  const isActive = location.pathname === to;

  return (
    <Link
      to={to}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '12px',
        padding: '10px 16px',
        borderRadius: 1,
        textDecoration: 'none',
        fontSize: '14px',
        fontWeight: 500,
        color: isActive ? '#E7ECF2' : '#8FA0B3',
        background: isActive ? 'rgba(255, 255, 255, 0.05)' : 'transparent',
        transition: 'background 0.2s, color 0.2s'
      }}
    >
      <Icon size={18} color="#FF8F3D" />
      <span>{children}</span>
    </Link>
  );
};

const ROUTE_TITLES = {
  "/dashboard": "Visão Geral",
  "/documents": "Documentos do SGI",
  "/assistant": "Assistente IA · SGI",
  "/non-conformities": "Não-Conformidades",
  "/logs": "Logs de Auditoria",
  "/users": "Gerenciamento de Usuários",
  "/profile": "Meu Perfil",
};

export default function Dashboard({ user, onLogout }) {
  const location = useLocation();
  const [documents, setDocuments] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [nonConformities, setNonConformities] = useState([]);
  const [readerStats, setReaderStats] = useState({ registeredCount: 0, expectedCount: 95 });
  const [headerActions, setHeaderActions] = useState(null);
  const [selected, setSelected] = useState(null);
  const [ncDocument, setNcDocument] = useState(null);
  const [ncDescription, setNcDescription] = useState("");
  const [ncIsSubmitting, setNcIsSubmitting] = useState(false);
  const [showDelayedAlert, setShowDelayedAlert] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const refreshAllData = useCallback(async () => {
    try {
      const [docsRes, logsRes, ncRes, readerStatsRes] = await Promise.all([
        fetch("/api/documents"),
        fetch("/api/audit-log"),
        fetch("/api/non-conformities"),
        fetch("/api/dashboard/reader-stats")
      ]);

      if (docsRes.status === 401 || docsRes.status === 403) {
        onLogout();
        return;
      }
      if (docsRes.ok) {
        const importedDocuments = await docsRes.json();
        setDocuments(importedDocuments);
        const delayedDocs = importedDocuments.filter(p => reviewStatus(p.date).label === "Revisão atrasada");
        if (delayedDocs.length > 0 && !sessionStorage.getItem('delayedAlertShown')) {
          setShowDelayedAlert(true);
        }
      }
      if (logsRes.ok) setAuditLogs(await logsRes.json());
      if (ncRes.ok) setNonConformities(await ncRes.json());
      if (readerStatsRes.ok) setReaderStats(await readerStatsRes.json());
    } catch (error) {
      console.warn("Erro ao carregar dados da API.", error);
    }
  }, [onLogout]);

  useEffect(() => {
    const initTimer = setTimeout(() => {
      refreshAllData();
    }, 0);
    const interval = setInterval(refreshAllData, 30000);
    return () => {
      clearTimeout(initTimer);
      clearInterval(interval);
    };
  }, [refreshAllData]);

  const toggleRead = async (id, e) => {
    e.stopPropagation();
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(id)}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || 'Erro ao marcar revisão');
      }
      await refreshAllData();
    } catch (error) {
      console.error('Erro:', error);
      alert('Erro ao marcar revisão: ' + error.message);
    }
  };

  const handleSaveNonConformity = async (e) => {
    e.preventDefault();
    if (!ncDescription.trim()) {
      alert('Descrição obrigatória');
      return;
    }
    
    setNcIsSubmitting(true);
    try {
      const response = await fetch('/api/non-conformities', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          documentId: ncDocument.id,
          documentName: ncDocument.title,
          description: ncDescription
        })
      });
      
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || 'Erro ao registrar não-conformidade');
      }
      
      alert('✓ Não-conformidade registrada com sucesso');
      setNcDocument(null);
      setNcDescription('');
      await refreshAllData();
    } catch (error) {
      console.error('Erro:', error);
      alert('Erro: ' + error.message);
    } finally {
      setNcIsSubmitting(false);
    }
  };

  const approveDocumentByUser = async (docId) => {
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(docId)}/user-approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || 'Erro ao aprovar revisão');
      }
      
      alert('✓ Revisão aprovada com sucesso');
      await refreshAllData();
      setSelected(null);
    } catch (error) {
      console.error('Erro:', error);
      alert('Erro: ' + error.message);
    }
  };

  const disapproveDocumentByUser = async (docId) => {
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(docId)}/user-disapprove`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || 'Erro ao desaprovar revisão');
      }
      
      alert('✓ Revisão desaprovada');
      await refreshAllData();
      setSelected(null);
    } catch (error) {
      console.error('Erro:', error);
      alert('Erro: ' + error.message);
    }
  };

  const markDocumentViewedByAuditor = async (docId, e) => {
    e?.stopPropagation?.();
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(docId)}/auditor-viewed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      });
      
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err.message || 'Erro ao marcar documento como visto');
      }
      
      alert('✓ Documento marcado como visualizado pelo auditor');
      await refreshAllData();
      setSelected(null);
    } catch (error) {
      console.error('Erro:', error);
      alert('Erro: ' + error.message);
    }
  };

  const contextValue = {
    documents, auditLogs, nonConformities, readerStats, user, setHeaderActions,
    selected, setSelected, ncDocument, setNcDocument,
    ncDescription, setNcDescription, ncIsSubmitting,
    refreshAllData, toggleRead, handleSaveNonConformity,
    approveDocumentByUser, disapproveDocumentByUser, markDocumentViewedByAuditor
  };

  return (
<DashboardContext.Provider value={contextValue}>
  <div style={{
    display: 'flex',
   // flexDirection: 'row',
    height: '100dvh',
    width: '100%',
    overflow: 'hidden',
    background: '#0A0E13', // Cor 'canvas'
    color: '#E7ECF2',
    fontFamily: "'Oxanium', sans-serif"
  }}>
    <style>{`
      @import url('https://fonts.googleapis.com/css2?family=Oxanium:wght@300;400;500;600;700;800&display=swap');
      * { box-sizing: border-box; }
      .sgi-mobile-menu-btn { display: none; }
      .sgi-app-footer {
        min-height: 38px;
        flex-shrink: 0;
        padding: 8px 24px;
        border-top: 1px solid #1E2836;
        display: grid;
        grid-template-columns: 1fr auto 1fr;
        align-items: center;
        gap: 8px;
        background: #121821;
        color: #8FA0B3;
        font-size: 11px;
      }
      .sgi-app-footer-license {
        color: #E7ECF2;
        text-align: center;
      }
      .sgi-app-footer > :last-child {
        text-align: right;
      }
      @media (max-width: 900px) {
        .sgi-app-header { padding: 10px 16px !important; }
        .sgi-app-footer {
          grid-template-columns: 1fr;
          padding: 8px 16px;
          text-align: center;
        }
        .sgi-app-footer > :last-child { text-align: center; }
        .sgi-page-header-actions { width: 100%; justify-content: flex-start !important; }
        .sgi-sidebar {
          position: fixed;
          top: 0;
          bottom: 0;
          left: 0;
          z-index: 90;
          transform: translateX(-100%);
          transition: transform 0.2s ease;
        }
        .sgi-sidebar.open { transform: translateX(0); }
        .sgi-mobile-menu-btn { display: inline-flex !important; }
      }
    `}</style>
    
    {/* COLUNA ESQUERDA: Sidebar */}
    <aside className={`sgi-sidebar ${mobileMenuOpen ? 'open' : ''}`} style={{
      width: '258px',
      flexShrink: 0,
      background: '#121821', // Cor 'surface'
      borderRight: '1px solid #1E2836',
      display: 'flex',
      flexDirection: 'column',
      padding: '1.5rem',
      overflowY: 'auto'
    }}>
      
      <div style={{ paddingBottom: '1.5rem', marginBottom: '1.5rem', borderBottom: '1px solid #1E2836' }}>
         <div className="mono" style={{ fontSize: 14, letterSpacing: "0.1em", color: "#FF8F3D", fontWeight: 700 }}>SGI · INTERJATO</div>
         <div className="mono" style={{ fontSize: 10, color: "#56667A" }}>ISO/IEC 27001 · 20000-1</div>
      </div>

      <nav style={{ display: 'flex', flexDirection: 'column', gap: '8px', flex: 1 }}>
        <NavLink to="/dashboard" icon={LayoutDashboard}>Dashboard</NavLink>
        <NavLink to="/documents" icon={BookOpen}>Documentos</NavLink>
        <NavLink to="/assistant" icon={Sparkles}>Assistente IA</NavLink>
        {user.role !== 'leitor' && <NavLink to="/non-conformities" icon={AlertTriangle}>Não-Conformidades</NavLink>}
        {user.role !== 'leitor' && <NavLink to="/logs" icon={GanttChartSquare}>Logs</NavLink>}
        {user.role === 'admin' && <NavLink to="/users" icon={Users}>Usuários</NavLink>}
      </nav>

      <div style={{ borderTop: '1px solid #1E2836', paddingTop: '1.5rem', marginTop: '1.5rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '1rem', marginBottom: '1.5rem' }}>
          <User size={20} color="#FF8F3D"/>
          <div>
            <div style={{ fontSize: 14,fontWeight: 500, color: '#E7ECF2' }}>{user.name}</div>
            <div style={{ fontSize: 12, color: '#8FA0B3' }}>{roleLabels[user.role] || "Usuário"}</div>
          </div>
        </div>
        
        <div style={{ display: 'flex', gap: '0.5rem' }}>
          <Link to="/profile" style={{ flex: 1, textAlign: 'center', background: '#1B2530', border: '1px solid #33445A', color: '#8FA0B3', borderRadius: 1, padding: '8px', textDecoration: 'none', fontSize: 10 }}>
            Meu Perfil
          </Link>
          <button onClick={onLogout} title="Sair" style={{ background: '#1B2530', border: '1px solid #33445A', color: '#8FA0B3', borderRadius: 1, padding: '8px', cursor: 'pointer' }}>
            <LogOut size={15} color="#FF8F3D" />
          </button>
        </div>
      </div>
    </aside>

    {/* COLUNA CENTRAL: Conteúdo Principal */}
    <div style={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        background: '#0A0E13' // Cor de fundo do canvas para a área de conteúdo
    }}>
        <header className="sgi-app-header" style={{
            minHeight: '70px',
            height: 'auto',
            borderBottom: '1px solid #1E2836',
            flexShrink: 0,
            padding: '10px 24px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: '12px',
            background: '#121821' // Cor 'surface' para o header
        }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', minWidth: 0 }}>
              <button
                type="button"
                onClick={() => setMobileMenuOpen((prev) => !prev)}
                className="sgi-mobile-menu-btn"
                aria-label="Alternar menu"
                style={{
                  background: '#1B2530', border: '1px solid #33445A', color: '#E7ECF2',
                  borderRadius: 1, padding: 8, cursor: 'pointer', alignItems: 'center', justifyContent: 'center'
                }}
              >
                {mobileMenuOpen ? <X size={18} /> : <Menu size={18} />}
              </button>
              <h2 style={{margin: 0, fontSize: 18, fontWeight: 600, whiteSpace: 'nowrap'}}>{ROUTE_TITLES[location.pathname] || "Visão Geral"}</h2>
            </div>
            {headerActions}
        </header>
        <main style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            padding: '24px'
        }}>
            {showDelayedAlert && (
              <div style={{
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
                background: 'rgba(255, 93, 93, 0.1)', border: '1px solid rgba(255, 93, 93, 0.35)',
                color: '#FF5D5D', borderRadius: 1, padding: '10px 14px', marginBottom: 16, fontSize: 12.5
              }}>
                <span>
                  Atenção: existem documentos com <strong>revisão atrasada</strong> (há 12 meses ou mais) que exigem verificação.
                </span>
                <button
                  type="button"
                  onClick={() => { sessionStorage.setItem('delayedAlertShown', '1'); setShowDelayedAlert(false); }}
                  style={{ background: 'none', border: 'none', color: '#FF5D5D', cursor: 'pointer', fontSize: 16, lineHeight: 1 }}
                  aria-label="Fechar aviso"
                >
                  ×
                </button>
              </div>
            )}
            <Outlet />
        </main>
        <footer className="sgi-app-footer">
          <span>SGI · INTERJATO - Versão 2.0</span>
          <span className="sgi-app-footer-license">Licença: GLPI</span>
          <span>Criado pelo Centro de Operações de Segurança - SOC</span>
        </footer>
    </div>

    {/* Visualizador do documento selecionado */}
    <DocumentViewer key={selected?.id} document={selected} onClose={() => setSelected(null)} />

    {/* Modal de Não-Conformidade */}
    {ncDocument && (
      <div style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0, 0, 0, 0.7)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000
      }}>
        <div style={{
          background: '#121821',
          border: '1px solid #1E2836',
          borderRadius: 1,
          padding: '24px',
          width: '90%',
          maxWidth: '500px',
          maxHeight: '80vh',
          overflowY: 'auto',
          boxShadow: '0 20px 25px rgba(0, 0, 0, 0.5)'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, color: '#E7ECF2' }}>Registrar Não-Conformidade</h2>
            <button
              onClick={() => setNcDocument(null)}
              style={{
                background: 'none',
                border: 'none',
                color: '#8FA0B3',
                cursor: 'pointer',
                fontSize: 24
              }}
            >
              ×
            </button>
          </div>

          <form onSubmit={handleSaveNonConformity}>
            <div style={{ marginBottom: '16px' }}>
              <label style={{ display: 'block', fontSize: 12, color: '#8FA0B3', marginBottom: '6px', fontWeight: 500 }}>
                Documento Afetado
              </label>
              <input
                type="text"
                value={ncDocument?.title || ''}
                disabled
                style={{
                  width: '100%',
                  background: '#1B2530',
                  border: '1px solid #1E2836',
                  borderRadius: 1,
                  padding: '10px 12px',
                  color: '#8FA0B3',
                  fontSize: 12
                }}
              />
            </div>

            <div style={{ marginBottom: '16px' }}>
              <label style={{ display: 'block', fontSize: 12, color: '#8FA0B3', marginBottom: '6px', fontWeight: 500 }}>
                ID do Documento
              </label>
              <input
                type="text"
                value={ncDocument?.id || ''}
                disabled
                style={{
                  width: '100%',
                  background: '#1B2530',
                  border: '1px solid #1E2836',
                  borderRadius: 1,
                  padding: '10px 12px',
                  color: '#8FA0B3',
                  fontSize: 12
                }}
              />
            </div>

            <div style={{ marginBottom: '20px' }}>
              <label style={{ display: 'block', fontSize: 12, color: '#8FA0B3', marginBottom: '6px', fontWeight: 500 }}>
                Descrição da Não-Conformidade (máx. 5000 caracteres)
              </label>
              <textarea
                value={ncDescription}
                onChange={(e) => setNcDescription(e.target.value)}
                placeholder="Descreva detalhadamente o desvio ou não-conformidade encontrada..."
                maxLength={5000}
                rows={6}
                style={{
                  width: '100%',
                  background: '#1B2530',
                  border: '1px solid #1E2836',
                  borderRadius: 1,
                  padding: '10px 12px',
                  color: '#E7ECF2',
                  fontSize: 12,
                  fontFamily: "'Oxanium', sans-serif",
                  outline: 'none',
                  resize: 'vertical'
                }}
              />
              <div style={{ fontSize: 10, color: '#56667A', marginTop: '4px', textAlign: 'right' }}>
                {ncDescription.length} / 5000
              </div>
            </div>

            <div style={{ display: 'flex', gap: '8px' }}>
              <button
                type="submit"
                disabled={ncIsSubmitting}
                style={{
                  flex: 1,
                  background: '#FF5D5D',
                  border: 'none',
                  borderRadius: 1,
                  padding: '10px',
                  color: '#0A0E13',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: ncIsSubmitting ? 'not-allowed' : 'pointer',
                  opacity: ncIsSubmitting ? 0.5 : 1
                }}
              >
                {ncIsSubmitting ? 'Salvando...' : 'Registrar Não-Conformidade'}
              </button>
              <button
                type="button"
                onClick={() => setNcDocument(null)}
                style={{
                  flex: 1,
                  background: '#1B2530',
                  border: '1px solid #33445A',
                  borderRadius: 1,
                  padding: '10px',
                  color: '#8FA0B3',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                Cancelar
              </button>
            </div>
          </form>
        </div>
      </div>
    )}
  </div>
</DashboardContext.Provider>
  );
}
