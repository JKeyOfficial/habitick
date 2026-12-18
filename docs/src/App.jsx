import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { supabase } from './lib/supabase.js';
import { 
  getLocalDocs, 
  saveLocalDocs, 
  queueSync, 
  syncWithSupabase, 
  pushDocToSupabase, 
  deleteDocFromSupabase, 
  WELCOME_DOC_ID, 
  DEFAULT_WELCOME_CONTENT 
} from './lib/syncEngine.js';
import { NOTE_TEMPLATES, DEFAULT_TAGS } from './components/NoteTemplates.js';
import { AuthModal } from './components/AuthModal.jsx';
import { FormattingToolbar } from './components/FormattingToolbar.jsx';
import { FileManagerModal } from './components/FileManagerModal.jsx';
import DOMPurify from 'dompurify';
import { setSharedAuthCookie, getSharedAuthCookie, clearSharedAuthCookie } from './lib/sso.js';
import { decryptText } from './lib/crypto.js';
import { compressImageForDocs, formatBytes } from './lib/imageOptimizer.js';
import {
  PLACEHOLDER_PIXEL,
  uploadEncryptedImage,
  resolveEncryptedImageUrl,
  deleteEncryptedImage,
  flushPendingImageSync,
} from './lib/imageStorage.js';
import './index.css';

function formatInlineStyles(str) {
  return str
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/==([^=]+)==/g, '<mark style="background-color: #fef08a; color: #1e293b;">$1</mark>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function isSafeLinkHref(href) {
  if (!href || typeof href !== 'string') return false;
  try {
    const url = new URL(href, window.location.origin);
    return ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol);
  } catch {
    return false;
  }
}

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Derive a concise, human-readable title from any URL when pasting.
 * e.g. https://www.amazon.co.uk/Lepro-Lighting-Assistant/dp/B0D8NKPRKS?...
 *   -> "Lepro Lighting Assistant (amazon.co.uk)"
 */
function formatUrlDisplayTitle(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const host = url.hostname.replace(/^www\./i, '');
    const rawSegments = url.pathname
      .split('/')
      .map(s => {
        try { return decodeURIComponent(s).trim(); } catch { return s.trim(); }
      })
      .filter(Boolean);

    // Filter out boilerplate/ID/tracking path segments
    const ignoreExact = new Set(['dp', 'gp', 'product', 'p', 's', 'wiki', 'watch', 'article', 'articles', 'news', 'blog', 'post', 'posts', 'en', 'en-us', 'en-gb', 'index.html', 'index.php']);
    const candidates = rawSegments.filter(seg => {
      const lower = seg.toLowerCase();
      if (ignoreExact.has(lower)) return false;
      if (/^ref=/i.test(seg)) return false;
      if (/^\d{1,4}$/.test(seg)) return false; // years, months, days, short numeric IDs
      if (/^[A-Z0-9]{8,12}$/.test(seg)) return false; // Amazon ASINs like B0D8NKPRKS
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(seg)) return false; // UUIDs
      if (/^[a-z0-9_-]{24,}$/i.test(seg) && !seg.includes('-')) return false; // opaque tokens
      return /[a-zA-Z]{2,}/.test(seg);
    });

    // Pick the most descriptive slug (preferring hyphenated/underscored slugs)
    let bestSlug = '';
    if (candidates.length > 0) {
      bestSlug = candidates.reduce((best, cur) => {
        const curScore = (cur.includes('-') || cur.includes('_') ? 20 : 0) + cur.length;
        const bestScore = (best.includes('-') || best.includes('_') ? 20 : 0) + best.length;
        return curScore > bestScore ? cur : best;
      }, '');
    }

    if (bestSlug) {
      let clean = bestSlug
        .replace(/\.[a-z0-9]{2,4}$/i, '') // strip .html/.php etc.
        .replace(/[-_+]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      // Capitalize words if the slug is all lowercase
      if (clean && clean === clean.toLowerCase()) {
        clean = clean.replace(/\b[a-z]/g, c => c.toUpperCase());
      }

      if (clean.length > 56) {
        clean = `${clean.slice(0, 55).trim()}…`;
      }

      if (clean.length >= 3) {
        return `${clean} (${host})`;
      }
    }

    // Fallback: host + short path if non-trivial
    if (url.pathname && url.pathname !== '/') {
      const compact = `${host}${url.pathname}`;
      return compact.length > 48 ? `${compact.slice(0, 47)}…` : compact;
    }

    return host;
  } catch {
    return rawUrl.length > 48 ? `${rawUrl.slice(0, 47)}…` : rawUrl;
  }
}

function sanitizeHtml(html) {
  if (!html) return '<p><br></p>';
  return DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p', 'br', 'h1', 'h2', 'h3', 'ul', 'ol', 'li',
      'strong', 'b', 'em', 'i', 'u', 's', 'del',
      'blockquote', 'hr', 'span', 'code', 'mark', 'div', 'a',
      'figure', 'figcaption', 'img',
    ],
    ALLOWED_ATTR: [
      'style', 'class', 'href', 'target', 'rel', 'title',
      'src', 'alt', 'width', 'height', 'loading', 'decoding', 'contenteditable',
      'data-ht-img', 'data-ht-mime',
    ],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|data:image\/(?:webp|jpeg|png|gif);base64,|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
    ALLOW_DATA_ATTR: false,
    FORCE_BODY: true,
  });
}

function parseMarkdownToHtml(text) {
  if (!text) return '<p><br></p>';
  if (/<(p|div|span|a|h[1-6]|ul|ol|li|br|strong|b|em|i|mark|u|blockquote|hr|figure|img)\b[^>]*>/i.test(text)) {
    return sanitizeHtml(text);
  }

  const lines = text.split('\n');
  const htmlLines = [];
  let inList = false;

  for (let line of lines) {
    let processed = line
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    if (processed.startsWith('### ')) {
      if (inList) { htmlLines.push('</ul>'); inList = false; }
      htmlLines.push(`<h3>${formatInlineStyles(processed.slice(4))}</h3>`);
      continue;
    }
    if (processed.startsWith('## ')) {
      if (inList) { htmlLines.push('</ul>'); inList = false; }
      htmlLines.push(`<h2>${formatInlineStyles(processed.slice(3))}</h2>`);
      continue;
    }
    if (processed.startsWith('# ')) {
      if (inList) { htmlLines.push('</ul>'); inList = false; }
      htmlLines.push(`<h1>${formatInlineStyles(processed.slice(2))}</h1>`);
      continue;
    }

    if (processed.startsWith('- ') || processed.startsWith('* ')) {
      if (!inList) { htmlLines.push('<ul>'); inList = true; }
      htmlLines.push(`<li>${formatInlineStyles(processed.slice(2))}</li>`);
      continue;
    } else {
      if (inList) { htmlLines.push('</ul>'); inList = false; }
    }

    if (processed.startsWith('> ')) {
      htmlLines.push(`<blockquote>${formatInlineStyles(processed.slice(2))}</blockquote>`);
      continue;
    }

    if (processed.trim() === '---' || processed.trim() === '***') {
      htmlLines.push('<hr>');
      continue;
    }

    if (processed.trim() === '') {
      htmlLines.push('<p><br></p>');
    } else {
      htmlLines.push(`<p>${formatInlineStyles(processed)}</p>`);
    }
  }

  if (inList) htmlLines.push('</ul>');
  return sanitizeHtml(htmlLines.join(''));
}

function formatRelativeTime(dateStr) {
  if (!dateStr) return '';
  const date = new Date(dateStr);
  const now = new Date();
  const diffMs = now - date;
  if (diffMs < 0 || isNaN(diffMs)) return 'Just now';
  const diffSec = Math.floor(diffMs / 1000);
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return 'Yesterday';
  if (diffDay < 7) return `${diffDay}d ago`;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function deriveAutoTitle(content) {
  if (!content || content.startsWith('htv2:')) return '';
  const withBreaks = content
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/(div|p|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  const firstLine = withBreaks
    .split(/\r?\n/)
    .map(l => l.replace(/\s+/g, ' ').trim())
    .find(Boolean) || '';
  if (!firstLine) return '';
  if (firstLine.length <= 50) return firstLine;
  const sliced = firstLine.slice(0, 50);
  const lastSpace = sliced.lastIndexOf(' ');
  return (lastSpace > 20 ? sliced.slice(0, lastSpace) : sliced).trim();
}

function getDocDisplayTitle(doc) {
  if (doc?.title?.startsWith('htv2:')) {
    return 'Encrypted Note';
  }
  const trimmed = doc?.title?.trim();
  if (!trimmed || trimmed === 'Untitled Note') {
    return deriveAutoTitle(doc?.content) || 'Untitled Note';
  }
  return doc.title;
}

function getDocDisplaySnippet(doc) {
  if (!doc?.content) return 'Empty note...';
  if (doc.content.startsWith('htv2:')) {
    return 'Protected encrypted content';
  }
  const clean = doc.content
    .replace(/<img\b[^>]*>/gi, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[#*`_~>\-\[\]]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return clean ? (clean.length > 55 ? clean.slice(0, 55) + '...' : clean) : 'Empty note...';
}

const DEFAULT_DOC = {
  id: WELCOME_DOC_ID,
  title: 'Welcome to HabiTick Docs',
  content: DEFAULT_WELCOME_CONTENT,
  tag: 'General',
  is_pinned: true,
  is_archived: false,
  word_count: 95,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString()
};

export default function App() {
  const [session, setSession] = useState(null);
  const [docs, setDocs] = useState(() => {
    const cached = getLocalDocs();
    return cached.length > 0 ? cached : [DEFAULT_DOC];
  });
  const [currentDocId, setCurrentDocId] = useState(() => {
    const cached = getLocalDocs();
    return cached.length > 0 ? cached[0].id : DEFAULT_DOC.id;
  });
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState('All');
  const tagScrollRef = useRef(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [focusMode, setFocusMode] = useState(() => localStorage.getItem('ht_docs_focus_mode') === 'true');
  const [theme, setTheme] = useState(() => localStorage.getItem('ht_theme') || 'dark');
  const [fontFamily, setFontFamily] = useState(() => localStorage.getItem('ht_docs_font') || 'sans');
  const [fontSize, setFontSize] = useState(() => localStorage.getItem('ht_docs_size') || 'medium');
  const [syncStatus, setSyncStatus] = useState(() => {
    if (!navigator.onLine) return 'offline_saved';
    return 'synced';
  });
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [showTemplatesModal, setShowTemplatesModal] = useState(false);
  const [copiedNotification, setCopiedNotification] = useState(false);
  const [deleteConfirmId, setDeleteConfirmId] = useState(null);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [currentBlock, setCurrentBlock] = useState('p');
  const [isFileManagerOpen, setIsFileManagerOpen] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);

  // Sidebar Note Context Menu & Modal States (Right-click note actions: rename, delete, pin, duplicate)
  const [noteContextMenu, setNoteContextMenu] = useState(null); // { doc, x, y }
  const [renameModalDoc, setRenameModalDoc] = useState(null);
  const [renameTitleInput, setRenameTitleInput] = useState('');
  const [deleteModalDoc, setDeleteModalDoc] = useState(null);
  const [inlineRenamingId, setInlineRenamingId] = useState(null);
  const [inlineRenameTitle, setInlineRenameTitle] = useState('');
  const renameModalInputRef = useRef(null);
  const inlineRenameInputRef = useRef(null);
  const isCancellingInlineRenameRef = useRef(false);
  const longPressTimerRef = useRef(null);
  const longPressTriggeredRef = useRef(false);
  const touchStartCoordsRef = useRef({ x: 0, y: 0 });
  const ignoreNextClickRef = useRef(false);
  const [userProfile, setUserProfile] = useState(() => {
    try {
      const cached = localStorage.getItem('ht_user_profile');
      return cached ? JSON.parse(cached) : null;
    } catch (e) {
      return null;
    }
  });

  const editorRef = useRef(null);
  const fileInputRef = useRef(null);
  const selectedImgElRef = useRef(null);
  const imgToastTimerRef = useRef(null);
  const imgResizeRef = useRef(null);
  const imgDragRef = useRef(null);
  const [selectedImgState, setSelectedImgState] = useState(null); // { rect, align, widthPct }
  const [imgToast, setImgToast] = useState(null);
  const [isEditorDragOver, setIsEditorDragOver] = useState(false);
  const [dropLineStyle, setDropLineStyle] = useState(null); // { top, left, width }
  const [lightboxImg, setLightboxImg] = useState(null); // { src, alt, caption }
  const [lightboxZoom, setLightboxZoom] = useState(1);
  const [lightboxPan, setLightboxPan] = useState({ x: 0, y: 0 });
  const lightboxPanRef = useRef(null);
  const syncTimeoutRef = useRef(null);
  const pendingDocRef = useRef(null);
  const lastSyncTimeRef = useRef(Date.now());
  const profileContainerRef = useRef(null);

  useEffect(() => {
    document.title = "HabiTick | Docs";
  }, []);

  // Close profile dropdown when clicking outside or pressing Escape
  useEffect(() => {
    if (!showProfileMenu) return;

    const handlePointerDown = (e) => {
      if (profileContainerRef.current && !profileContainerRef.current.contains(e.target)) {
        setShowProfileMenu(false);
      }
    };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setShowProfileMenu(false);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showProfileMenu]);

  // Apply theme to document
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem('ht_theme', theme);
  }, [theme]);

  // Fetch user profile from Supabase profiles table
  const fetchUserProfile = useCallback(async (userId) => {
    if (!userId) {
      setUserProfile(null);
      localStorage.removeItem('ht_user_profile');
      return;
    }
    try {
      // 1. Try local caches for instant 0ms load
      const cached = localStorage.getItem(`ht_user_profile_${userId}`) || localStorage.getItem('ht_user_profile');
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (parsed && (parsed.username || parsed.avatar_url)) {
            setUserProfile(parsed);
          }
        } catch (e) {}
      }

      // 2. Query Supabase with select('*') and maybeSingle() so it never fails
      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();

      if (data && !error) {
        setUserProfile(data);
        localStorage.setItem(`ht_user_profile_${userId}`, JSON.stringify(data));
        localStorage.setItem('ht_user_profile', JSON.stringify(data));
      } else if (error) {
        console.warn('Error fetching user profile:', error);
      }
    } catch (err) {
      console.warn('Error fetching user profile:', err);
    }
  }, []);

  const handleSignOut = async () => {
    clearSharedAuthCookie();
    setUserProfile(null);
    localStorage.removeItem('ht_user_profile');
    setShowProfileMenu(false);
    await supabase.auth.signOut();
  };

  // Supabase Auth listener & cross-domain SSO receiver
  useEffect(() => {
    let active = true;

    const initAuth = async () => {
      let activeSession = null;

      // 1. Check for cross-domain SSO tokens in URL hash only (never query params — avoids server log leakage)
      try {
        let at = null;
        let rt = null;

        if (window.location.hash) {
          const cleanHash = window.location.hash.startsWith('#') ? window.location.hash.substring(1) : window.location.hash;
          const hashParams = new URLSearchParams(cleanHash);
          at = hashParams.get('access_token');
          rt = hashParams.get('refresh_token');
        }

        if (rt) {
          // Fix potential space corruption of + in URL decoding
          const cleanAt = at ? at.replace(/ /g, '+') : null;
          const cleanRt = rt.replace(/ /g, '+');

          let res = null;
          if (cleanAt) {
            res = await supabase.auth.setSession({
              access_token: cleanAt,
              refresh_token: cleanRt
            });
          }
          if (!res?.data?.session) {
            res = await supabase.auth.refreshSession({
              refresh_token: cleanRt
            });
          }

          if (res?.data?.session) {
            activeSession = res.data.session;
            setSharedAuthCookie(res.data.session);
          } else if (res?.error) {
            console.warn('SSO token exchange note:', res.error.message);
          }

          // Clear the hash immediately so tokens are never stored in browser history or server logs
          if (window.history.replaceState) {
            window.history.replaceState(null, '', window.location.pathname);
          }
        }
      } catch (err) {
        console.warn('Cross-app SSO handoff warning:', err);
      }

      // 2. If not hydrated from hash, check existing local Supabase session
      if (!activeSession) {
        const { data } = await supabase.auth.getSession();
        activeSession = data?.session || null;
      }

      // 3. If still no active session, check shared cross-domain cookie (.habitick.app)
      if (!activeSession) {
        const sso = getSharedAuthCookie();
        if (sso?.refresh_token) {
          try {
            const cleanAt = sso.access_token ? String(sso.access_token).trim().replace(/ /g, '+') : null;
            const cleanRt = String(sso.refresh_token).trim().replace(/ /g, '+');
            let res = null;
            if (cleanAt) {
              res = await supabase.auth.setSession({
                access_token: cleanAt,
                refresh_token: cleanRt
              });
            }
            if (!res?.data?.session) {
              res = await supabase.auth.refreshSession({
                refresh_token: cleanRt
              });
            }
            if (res?.data?.session) {
              activeSession = res.data.session;
              setSharedAuthCookie(res.data.session);
            }
          } catch (cookieErr) {
            console.warn('Cross-app SSO cookie hydration warning:', cookieErr);
          }
        }
      }

      if (!active) return;
      setSession(activeSession ?? null);
      if (activeSession?.user?.id) {
        setIsAuthModalOpen(false);
        setSharedAuthCookie(activeSession);
        fetchUserProfile(activeSession.user.id);
        syncWithSupabase(activeSession.user.id, setSyncStatus).then(mergedDocs => {
          if (!active) return;
          if (mergedDocs && mergedDocs.length > 0) {
            setDocs(mergedDocs);
            if (!currentDocId || !mergedDocs.some(d => d.id === currentDocId)) {
              setCurrentDocId(mergedDocs[0].id);
            }
          }
        });
      }
    };

    initAuth();

    // Re-run initAuth on URL hash changes or returning from browser back/forward cache
    window.addEventListener('hashchange', initAuth);
    window.addEventListener('pageshow', initAuth);

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      setSession(session);
      if (session?.user?.id) {
        setIsAuthModalOpen(false);
        setSharedAuthCookie(session);
        fetchUserProfile(session.user.id);
        syncWithSupabase(session.user.id, setSyncStatus).then(mergedDocs => {
          if (active && mergedDocs && mergedDocs.length > 0) {
            setDocs(mergedDocs);
            setCurrentDocId(prevId =>
              mergedDocs.some(d => d.id === prevId) ? prevId : mergedDocs[0].id
            );
          }
        });
      } else if (event === 'SIGNED_OUT') {
        clearSharedAuthCookie();
        setUserProfile(null);
        localStorage.removeItem('ht_user_profile');
      }
    });

    return () => {
      active = false;
      window.removeEventListener('hashchange', initAuth);
      window.removeEventListener('pageshow', initAuth);
      subscription?.unsubscribe();
    };
  }, [fetchUserProfile, currentDocId]);

  // Ensure Auth Modal closes when session is active
  useEffect(() => {
    if (session?.user?.id && isAuthModalOpen) {
      setIsAuthModalOpen(false);
    }
  }, [session?.user?.id, isAuthModalOpen]);

  // Flush pending unpushed note immediately (e.g. on blur, tab hide, or unload)
  const flushPendingPush = useCallback(() => {
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = null;
    }
    if (pendingDocRef.current && session?.user?.id && navigator.onLine) {
      pushDocToSupabase(pendingDocRef.current, session.user.id, setSyncStatus);
      pendingDocRef.current = null;
    }
  }, [session?.user?.id]);

  // Online / Offline Network listeners and Tab Visibility Lifecycle
  useEffect(() => {
    const handleOnline = () => {
      if (session?.user?.id) {
        setSyncStatus('syncing');
        syncWithSupabase(session.user.id, setSyncStatus).then(mergedDocs => {
          if (mergedDocs && mergedDocs.length > 0) {
            setDocs(mergedDocs);
          }
        });
      } else {
        setSyncStatus('guest');
      }
    };

    const handleOffline = () => {
      setSyncStatus('offline_saved');
    };

    // When tab becomes hidden, immediately save any pending draft.
    // When returning after > 5 minutes, pull remote changes.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingPush();
      } else if (document.visibilityState === 'visible') {
        const elapsed = Date.now() - lastSyncTimeRef.current;
        if (elapsed > 5 * 60 * 1000 && session?.user?.id && navigator.onLine) {
          lastSyncTimeRef.current = Date.now();
          syncWithSupabase(session.user.id, setSyncStatus).then(mergedDocs => {
            if (mergedDocs && mergedDocs.length > 0) {
              setDocs(mergedDocs);
            }
          });
        }
      }
    };

    const handleBeforeUnload = () => {
      flushPendingPush();
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('beforeunload', handleBeforeUnload);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [session?.user?.id, flushPendingPush]);

  // Keyboard Shortcuts (Cmd+K search, Cmd+O file manager)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        document.getElementById('doc-search-bar')?.focus();
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        setIsFileManagerOpen(prev => !prev);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '/') {
        e.preventDefault();
        setSidebarOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Proactive background decryption if any loaded doc title/content is still encrypted with htv2:
  useEffect(() => {
    if (!session?.user?.id) return;
    const hasEncryptedDocs = docs.some(d => d.title?.startsWith('htv2:') || d.content?.startsWith('htv2:'));
    if (!hasEncryptedDocs) return;

    let isSubscribed = true;
    (async () => {
      let updated = false;
      const decrypted = await Promise.all(docs.map(async (doc) => {
        let title = doc.title;
        let content = doc.content;
        if (title?.startsWith('htv2:')) {
          try {
            const decTitle = await decryptText(title, session.user.id);
            if (decTitle && decTitle !== title) { title = decTitle; updated = true; }
          } catch {}
        }
        if (content?.startsWith('htv2:')) {
          try {
            const decContent = await decryptText(content, session.user.id);
            if (decContent && decContent !== content) { content = decContent; updated = true; }
          } catch {}
        }
        return { ...doc, title, content };
      }));

      if (isSubscribed && updated) {
        setDocs(decrypted);
        saveLocalDocs(decrypted);
      }
    })();

    return () => { isSubscribed = false; };
  }, [session?.user?.id, docs]);

  // Focus Mode: auto-reveal sidebar when moving mouse to the left screen margin
  useEffect(() => {
    if (!focusMode) return;
    const handleMouseMove = (e) => {
      if (!sidebarOpen && e.clientX <= 20 && window.innerWidth >= 768) {
        setSidebarOpen(true);
      }
    };
    window.addEventListener('mousemove', handleMouseMove);
    return () => window.removeEventListener('mousemove', handleMouseMove);
  }, [focusMode, sidebarOpen]);

  // Active document memo
  const currentDoc = useMemo(() => {
    return docs.find(d => d.id === currentDocId) || docs[0] || DEFAULT_DOC;
  }, [docs, currentDocId]);

  // Synchronize contentEditable with active doc without cursor jumping during typing
  useEffect(() => {
    if (editorRef.current && currentDoc) {
      const formattedHtml = parseMarkdownToHtml(currentDoc.content || '');
      if (editorRef.current.innerHTML !== formattedHtml) {
        editorRef.current.innerHTML = formattedHtml;
      }
    }
  }, [currentDocId]);

  const showImgToast = (message, duration = 2600) => {
    setImgToast(message);
    if (imgToastTimerRef.current) clearTimeout(imgToastTimerRef.current);
    if (duration > 0) {
      imgToastTimerRef.current = setTimeout(() => setImgToast(null), duration);
    }
  };

  const getFigureAlign = (fig) => {
    if (!fig) return 'center';
    if (fig.classList.contains('ht-align-left')) return 'left';
    if (fig.classList.contains('ht-align-right')) return 'right';
    if (fig.classList.contains('ht-align-float-left')) return 'float-left';
    if (fig.classList.contains('ht-align-float-right')) return 'float-right';
    return 'center';
  };

  const getFigureWidthPct = (fig) => {
    if (!fig || !editorRef.current) return 75;
    const inlineW = fig.style.width;
    if (inlineW && inlineW.endsWith('%')) {
      const parsed = parseFloat(inlineW);
      if (!Number.isNaN(parsed)) return Math.round(Math.max(20, Math.min(100, parsed)));
    }
    const editorW = editorRef.current.clientWidth || 1;
    return Math.round(Math.max(20, Math.min(100, (fig.getBoundingClientRect().width / editorW) * 100)));
  };

  const syncSelectedImageRect = () => {
    const fig = selectedImgElRef.current;
    if (!fig || !editorRef.current || !editorRef.current.contains(fig)) {
      selectedImgElRef.current = null;
      setSelectedImgState(null);
      return;
    }
    const rect = fig.getBoundingClientRect();
    setSelectedImgState({
      rect: { top: rect.top, left: rect.left, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      align: getFigureAlign(fig),
      widthPct: getFigureWidthPct(fig),
    });
  };

  const clearSelectedImage = () => {
    if (selectedImgElRef.current) {
      selectedImgElRef.current.classList.remove('ht-img-selected');
      selectedImgElRef.current = null;
    }
    setSelectedImgState(null);
  };

  const selectImageFigure = (fig) => {
    if (!fig) {
      clearSelectedImage();
      return;
    }
    if (selectedImgElRef.current && selectedImgElRef.current !== fig) {
      selectedImgElRef.current.classList.remove('ht-img-selected');
    }
    selectedImgElRef.current = fig;
    fig.classList.add('ht-img-selected');
    syncSelectedImageRect();
  };

  const handleEditorInput = () => {
    if (!editorRef.current) return;
    // Strip transient selection ring and swap blob: URLs for placeholder pixels in saved HTML
    const selectedFig = editorRef.current.querySelector('figure.ht-img-selected');
    if (selectedFig) selectedFig.classList.remove('ht-img-selected');
    const storedImgs = Array.from(editorRef.current.querySelectorAll('img[data-ht-img]'));
    const savedSrcs = storedImgs.map((img) => {
      const prev = img.getAttribute('src');
      if (prev && prev.startsWith('blob:')) {
        img.setAttribute('src', PLACEHOLDER_PIXEL);
        return prev;
      }
      return null;
    });
    const html = editorRef.current.innerHTML;
    storedImgs.forEach((img, idx) => {
      if (savedSrcs[idx]) img.setAttribute('src', savedSrcs[idx]);
    });
    if (selectedFig) selectedFig.classList.add('ht-img-selected');
    handleUpdateCurrentDoc({ content: html });
    if (selectedImgElRef.current) {
      syncSelectedImageRect();
    }
    // Focus Mode: auto-collapse sidebar when user begins typing
    if (focusMode && sidebarOpen && window.innerWidth >= 768) {
      setSidebarOpen(false);
    }
  };

  const insertCompressedImage = async (file) => {
    if (!file || !editorRef.current) return;
    showImgToast('Compressing image…', 0);
    try {
      const result = await compressImageForDocs(file);
      const fig = document.createElement('figure');
      fig.className = 'ht-img-figure ht-align-center';
      fig.setAttribute('contenteditable', 'false');
      const isPortrait = result.width && result.height && result.height > result.width * 1.15;
      fig.style.width = isPortrait ? '55%' : '75%';

      const img = document.createElement('img');
      const uploaded = await uploadEncryptedImage(result.dataUrl, session?.user?.id, currentDocId);
      if (uploaded) {
        img.setAttribute('src', uploaded.objectUrl);
        img.setAttribute('data-ht-img', uploaded.path);
        img.setAttribute('data-ht-mime', uploaded.mime);
      } else {
        img.setAttribute('src', result.dataUrl);
      }
      img.setAttribute('alt', (file.name || 'Image').replace(/\.[^.]+$/, ''));
      img.setAttribute('loading', 'lazy');
      img.setAttribute('decoding', 'async');
      if (result.width) img.setAttribute('width', String(result.width));
      if (result.height) img.setAttribute('height', String(result.height));

      const caption = document.createElement('figcaption');
      caption.setAttribute('contenteditable', 'true');
      fig.appendChild(img);
      fig.appendChild(caption);

      const trailingPara = document.createElement('p');
      trailingPara.innerHTML = '<br>';

      const editor = editorRef.current;
      const sel = window.getSelection?.();
      let inserted = false;
      if (sel && sel.rangeCount > 0 && editor.contains(sel.anchorNode)) {
        let block = sel.anchorNode;
        while (block && block !== editor && block.parentNode !== editor) {
          block = block.parentNode;
        }
        if (block && block.parentNode === editor) {
          block.after(fig, trailingPara);
          inserted = true;
        }
      }
      if (!inserted) {
        editor.appendChild(fig);
        editor.appendChild(trailingPara);
      }

      handleEditorInput();
      selectImageFigure(fig);

      const finalBytes = uploaded ? uploaded.bytes : result.compressedBytes;
      const savedMsg = uploaded
        ? `Uploaded ${formatBytes(result.originalBytes)} → ${formatBytes(finalBytes)} (${result.format}, E2EE)`
        : result.skipped
          ? `Added ${formatBytes(finalBytes)} ${result.format}`
          : `Compressed ${formatBytes(result.originalBytes)} → ${formatBytes(finalBytes)} (${result.format})`;
      showImgToast(savedMsg, 2800);
    } catch (err) {
      showImgToast(err?.message || 'Could not insert image.', 3200);
    }
  };

  const handleImageFileChange = async (e) => {
    const files = Array.from(e.target.files || []).filter(f => f.type?.startsWith('image/'));
    e.target.value = '';
    for (const file of files) {
      await insertCompressedImage(file);
    }
  };

  const handleImageAlign = (align) => {
    const fig = selectedImgElRef.current;
    if (!fig) return;
    fig.classList.remove(
      'ht-align-left',
      'ht-align-center',
      'ht-align-right',
      'ht-align-float-left',
      'ht-align-float-right'
    );
    fig.classList.add(`ht-align-${align}`);
    // Keep floated images at a comfortable readable width so text wraps cleanly
    if ((align === 'float-left' || align === 'float-right') && getFigureWidthPct(fig) > 55) {
      fig.style.width = '42%';
    }
    handleEditorInput();
    requestAnimationFrame(syncSelectedImageRect);
  };

  const handleImageWidthPreset = (pct) => {
    const fig = selectedImgElRef.current;
    if (!fig) return;
    fig.style.width = `${pct}%`;
    handleEditorInput();
    requestAnimationFrame(syncSelectedImageRect);
  };

  const handleImageMove = (direction) => {
    const fig = selectedImgElRef.current;
    const editor = editorRef.current;
    if (!fig || !editor || fig.parentNode !== editor) return;
    if (direction === 'up') {
      let prev = fig.previousElementSibling;
      while (prev && prev.tagName === 'P' && !prev.textContent.trim() && !prev.querySelector('img')) {
        prev = prev.previousElementSibling;
      }
      if (prev) editor.insertBefore(fig, prev);
    } else {
      let next = fig.nextElementSibling;
      while (next && next.tagName === 'P' && !next.textContent.trim() && !next.querySelector('img')) {
        next = next.nextElementSibling;
      }
      if (next) next.after(fig);
    }
    handleEditorInput();
    fig.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    requestAnimationFrame(syncSelectedImageRect);
  };

  const handleOpenImageFullscreen = (figOverride = null) => {
    const fig = figOverride || selectedImgElRef.current;
    if (!fig) return;
    const img = fig.querySelector('img');
    if (!img) return;
    const src = img.getAttribute('src');
    if (!src) return;
    const caption = fig.querySelector('figcaption')?.textContent?.trim() || '';
    setLightboxZoom(1);
    setLightboxPan({ x: 0, y: 0 });
    setLightboxImg({ src, alt: img.getAttribute('alt') || 'Image', caption });
  };

  const handleImageDelete = () => {
    const fig = selectedImgElRef.current;
    if (!fig) return;
    const storedPath = fig.querySelector('img[data-ht-img]')?.getAttribute('data-ht-img');
    clearSelectedImage();
    fig.remove();
    handleEditorInput();
    if (storedPath) {
      deleteEncryptedImage(storedPath);
    }
  };

  const handleStartImageResize = (e) => {
    const fig = selectedImgElRef.current;
    const editor = editorRef.current;
    if (!fig || !editor) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startWidth = fig.getBoundingClientRect().width;
    const editorWidth = editor.clientWidth || 1;
    imgResizeRef.current = { fig, startX, startWidth, editorWidth };

    const onMove = (ev) => {
      const state = imgResizeRef.current;
      if (!state) return;
      const dx = ev.clientX - state.startX;
      const align = getFigureAlign(state.fig);
      const deltaFactor = align === 'center' ? 2 : align === 'right' || align === 'float-right' ? -1 : 1;
      const newWidth = state.startWidth + dx * deltaFactor;
      const pct = Math.round(Math.max(20, Math.min(100, (newWidth / state.editorWidth) * 100)));
      state.fig.style.width = `${pct}%`;
      syncSelectedImageRect();
    };

    const onUp = () => {
      imgResizeRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      handleEditorInput();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const handleEditorDragOver = (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!isEditorDragOver) setIsEditorDragOver(true);
    }
  };

  const handleEditorDragLeave = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) {
      setIsEditorDragOver(false);
    }
  };

  const handleEditorDrop = async (e) => {
    setIsEditorDragOver(false);
    const files = Array.from(e.dataTransfer?.files || []).filter(f => f.type?.startsWith('image/'));
    if (files.length === 0) return;
    e.preventDefault();
    for (const file of files) {
      await insertCompressedImage(file);
    }
  };

  const handleEditorPointerDown = (e) => {
    const fig = e.target?.closest?.('figure.ht-img-figure');
    if (!fig || !editorRef.current?.contains(fig)) return;
    if (e.target.closest('figcaption')) return; // Allow typing inside caption
    if (e.button !== 0) return;

    selectImageFigure(fig);
    const editor = editorRef.current;
    const startY = e.clientY;
    let dragging = false;
    let dropTarget = null;
    let placeAfter = false;

    const onMove = (ev) => {
      if (!dragging && Math.abs(ev.clientY - startY) < 6) return;
      dragging = true;
      imgDragRef.current = true;
      const children = Array.from(editor.children).filter(el => el !== fig);
      if (children.length === 0) return;

      let chosen = children[children.length - 1];
      let after = true;
      for (const child of children) {
        const rect = child.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (ev.clientY < mid) {
          chosen = child;
          after = false;
          break;
        }
      }
      dropTarget = chosen;
      placeAfter = after;
      const r = chosen.getBoundingClientRect();
      const editorRect = editor.getBoundingClientRect();
      setDropLineStyle({
        top: after ? r.bottom : r.top,
        left: editorRect.left,
        width: editorRect.width,
      });
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      setDropLineStyle(null);
      if (dragging && dropTarget && dropTarget !== fig) {
        if (placeAfter) dropTarget.after(fig);
        else dropTarget.before(fig);
        handleEditorInput();
        requestAnimationFrame(syncSelectedImageRect);
      }
      imgDragRef.current = false;
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  // Keep floating image toolbar anchored during scroll/resize and clear on Escape/outside click
  useEffect(() => {
    if (!selectedImgState) return;
    const scrollEl = document.querySelector('.docs-canvas-scroll');
    const onSync = () => syncSelectedImageRect();
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        clearSelectedImage();
      } else if (
        (e.key === 'Delete' || e.key === 'Backspace') &&
        document.activeElement?.tagName !== 'FIGCAPTION' &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA' &&
        selectedImgElRef.current
      ) {
        const sel = window.getSelection?.();
        if (!sel || sel.isCollapsed) {
          e.preventDefault();
          handleImageDelete();
        }
      }
    };
    const onDocClick = (e) => {
      if (
        e.target.closest?.('.ht-img-toolbar') ||
        e.target.closest?.('.ht-img-resize-handle') ||
        e.target.closest?.('figure.ht-img-figure')
      ) {
        return;
      }
      clearSelectedImage();
    };
    scrollEl?.addEventListener('scroll', onSync, { passive: true });
    window.addEventListener('resize', onSync, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onDocClick);
    return () => {
      scrollEl?.removeEventListener('scroll', onSync);
      window.removeEventListener('resize', onSync);
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onDocClick);
    };
  }, [selectedImgState !== null]);

  // Flush queued offline image uploads/deletes on sign-in and reconnect
  useEffect(() => {
    const userId = session?.user?.id;
    if (!userId) return;
    flushPendingImageSync(userId);
    const onOnline = () => flushPendingImageSync(userId);
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [session?.user?.id]);

  // Close fullscreen image lightbox on Escape
  useEffect(() => {
    if (!lightboxImg) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setLightboxImg(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxImg]);

  // Clear image selection & hydrate E2EE Supabase Storage images when switching docs
  useEffect(() => {
    clearSelectedImage();
    const userId = session?.user?.id;
    const editor = editorRef.current;
    if (!userId || !editor) return;
    let cancelled = false;
    const imgs = editor.querySelectorAll('img[data-ht-img]');
    imgs.forEach(async (img) => {
      const path = img.getAttribute('data-ht-img');
      const mime = img.getAttribute('data-ht-mime') || 'image/webp';
      const url = await resolveEncryptedImageUrl(path, mime, userId);
      if (!cancelled && url && editor.contains(img)) {
        img.setAttribute('src', url);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [currentDocId, session?.user?.id]);

  const handleEditorPaste = (e) => {
    const clipboardData = e.clipboardData || window.clipboardData;
    if (!clipboardData) return;

    // 0. Pasting an image from clipboard (screenshots, copy image, etc.) -> smart compress
    const items = Array.from(clipboardData.items || []);
    const imageItem = items.find(item => item.type?.startsWith('image/'));
    if (imageItem) {
      const file = imageItem.getAsFile?.();
      if (file) {
        e.preventDefault();
        insertCompressedImage(file);
        return;
      }
    }

    const htmlData = clipboardData.getData('text/html');
    const plainText = clipboardData.getData('text/plain');

    // 1. Pasting rich HTML containing links (e.g. Chrome/Edge address bar copy -> <a href="...">Title</a>)
    if (htmlData && /<a\b[^>]*href=/i.test(htmlData)) {
      e.preventDefault();
      const sanitized = DOMPurify.sanitize(htmlData, {
        ALLOWED_TAGS: ['a', 'strong', 'b', 'em', 'i', 'u', 's', 'code', 'br', 'p', 'ul', 'ol', 'li'],
        ALLOWED_ATTR: ['href', 'target', 'rel'],
        ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
        ALLOW_DATA_ATTR: false,
      });

      // Normalize all pasted anchors to open safely in a new tab and shorten raw URL labels
      const tempDiv = document.createElement('div');
      tempDiv.innerHTML = sanitized;
      tempDiv.querySelectorAll('a').forEach((a) => {
        const href = a.getAttribute('href');
        if (!isSafeLinkHref(href)) {
          a.replaceWith(document.createTextNode(a.textContent || ''));
        } else {
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          a.setAttribute('title', href);
          const currentLabel = (a.textContent || '').trim();
          if (!currentLabel || /^https?:\/\//i.test(currentLabel)) {
            a.textContent = formatUrlDisplayTitle(href);
          }
        }
      });

      document.execCommand('insertHTML', false, `${tempDiv.innerHTML}&nbsp;`);
      handleEditorInput();
      return;
    }

    // 2. Pasting a standalone plain-text URL -> auto-shorten into a clickable titled link
    if (plainText && /^https?:\/\/[^\s<>"']+$/i.test(plainText.trim())) {
      const cleanUrl = plainText.trim();
      if (isSafeLinkHref(cleanUrl)) {
        e.preventDefault();
        const safeUrl = escapeHtmlAttr(cleanUrl);
        const displayTitle = escapeHtmlAttr(formatUrlDisplayTitle(cleanUrl));
        document.execCommand(
          'insertHTML',
          false,
          `<a href="${safeUrl}" target="_blank" rel="noopener noreferrer" title="${safeUrl}">${displayTitle}</a>&nbsp;`
        );
        handleEditorInput();
      }
    }
  };

  const handleEditorClick = (e) => {
    const anchor = e.target?.closest?.('a');
    if (!anchor) return;
    // Do not hijack drag-selections across link text
    const sel = window.getSelection?.();
    if (sel && sel.toString().length > 0) return;

    const href = anchor.getAttribute('href');
    if (isSafeLinkHref(href)) {
      e.preventDefault();
      window.open(anchor.href, '_blank', 'noopener,noreferrer');
    }
  };

  const handleExecCommand = (command, value = null) => {
    if (editorRef.current) editorRef.current.focus();
    document.execCommand(command, false, value);
    handleEditorInput();
  };

  const handleApplyTextColor = (color) => {
    if (editorRef.current) editorRef.current.focus();

    if (!color || color === 'default' || color === 'inherit') {
      // Apply a unique sentinel color so browser natively handles range splitting
      // and extraction from parent colored font/span elements
      const sentinel = '#000001';
      document.execCommand('foreColor', false, sentinel);

      if (editorRef.current) {
        // 1. Clean up any <font> tags created with sentinel color
        const matchingFonts = editorRef.current.querySelectorAll(
          `font[color="${sentinel}"], font[color="rgb(0, 0, 1)"], font[color="#000001"]`
        );
        matchingFonts.forEach((el) => {
          el.removeAttribute('color');
          el.style.color = '';
          // If the font tag has no other styling attributes, unwrap it cleanly
          if (!el.getAttribute('size') && !el.getAttribute('face') && (!el.getAttribute('style') || !el.style.cssText)) {
            try {
              const parent = el.parentNode;
              if (parent) {
                while (el.firstChild) {
                  parent.insertBefore(el.firstChild, el);
                }
                parent.removeChild(el);
              }
            } catch (e) {
              // Graceful fallback
            }
          }
        });

        // 2. Clean up any styled elements if the browser applied inline CSS
        const matchingStyled = editorRef.current.querySelectorAll(
          `[style*="0, 0, 1"], [style*="${sentinel}"]`
        );
        matchingStyled.forEach((el) => {
          el.style.color = '';
          if (el.tagName === 'SPAN' && (!el.getAttribute('style') || !el.style.cssText) && !el.className && !el.id) {
            try {
              const parent = el.parentNode;
              if (parent) {
                while (el.firstChild) {
                  parent.insertBefore(el.firstChild, el);
                }
                parent.removeChild(el);
              }
            } catch (e) {
              // Graceful fallback
            }
          }
        });
      }
    } else {
      document.execCommand('foreColor', false, color);
    }
    handleEditorInput();
  };

  const handleApplyHighlight = (color) => {
    if (editorRef.current) editorRef.current.focus();
    if (!color || color === 'transparent') {
      document.execCommand('removeFormat', false, null);
    } else {
      if (!document.execCommand('hiliteColor', false, color)) {
        document.execCommand('backColor', false, color);
      }
    }
    handleEditorInput();
  };

  const handleApplyFontSize = (sizePx) => {
    if (editorRef.current) editorRef.current.focus();
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    const span = document.createElement('span');
    span.style.fontSize = sizePx;
    try {
      span.appendChild(range.extractContents());
      range.insertNode(span);
      sel.selectAllChildren(span);
    } catch (e) {
      document.execCommand('fontSize', false, '4');
    }
    handleEditorInput();
  };

  const handleApplyBlock = (tag) => {
    setCurrentBlock(tag);
    if (editorRef.current) editorRef.current.focus();
    document.execCommand('formatBlock', false, `<${tag}>`);
    handleEditorInput();
  };

  // Switch active document (flushing pending save of prior doc first)
  const handleSelectDoc = (id) => {
    if (id === currentDocId) return;
    flushPendingPush();
    setCurrentDocId(id);
  };

  const buildUpdatedDoc = (doc, updates) => {
    const newContent = updates.content !== undefined ? updates.content : doc.content;
    const cleanText = (newContent || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const wordCount = cleanText ? cleanText.split(/\s+/).filter(Boolean).length : 0;
    const isContentModified = updates.content !== undefined;

    let nextTitle = updates.title !== undefined ? updates.title : doc.title;
    if (isContentModified && updates.title === undefined) {
      const currentTitle = (doc.title || '').trim();
      const prevAuto = deriveAutoTitle(doc.content);
      const isUnsetOrAuto = !currentTitle || currentTitle === 'Untitled Note' || (prevAuto && currentTitle === prevAuto);
      if (isUnsetOrAuto) {
        nextTitle = deriveAutoTitle(newContent) || 'Untitled Note';
      }
    }

    return {
      ...doc,
      ...updates,
      title: nextTitle,
      word_count: wordCount,
      updated_at: isContentModified ? new Date().toISOString() : (doc.updated_at || doc.created_at || new Date().toISOString())
    };
  };

  // Update current document with instant 0ms local save and debounced single-doc sync
  const handleUpdateCurrentDoc = (updates) => {
    if (!currentDoc) return;
    const updatedDoc = buildUpdatedDoc(currentDoc, updates);

    // Keep ref for immediate flush on blur/unload
    pendingDocRef.current = updatedDoc;

    // 1. Instant local state update (0ms latency, zero data loss)
    setDocs(prev => {
      const next = prev.map(d => d.id === updatedDoc.id ? updatedDoc : d);
      saveLocalDocs(next);
      return next;
    });

    // 2. Queue for offline sync (persisted to localStorage)
    queueSync(updatedDoc, 'upsert');

    // 3. Debounced single-doc write to Supabase (1500ms debounce saves 90%+ API requests)
    if (!session?.user?.id) {
      setSyncStatus('guest');
    } else if (!navigator.onLine) {
      setSyncStatus('offline_saved');
    } else {
      setSyncStatus('saving');
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      syncTimeoutRef.current = setTimeout(async () => {
        await pushDocToSupabase(updatedDoc, session.user.id, setSyncStatus);
        if (pendingDocRef.current?.id === updatedDoc.id) {
          pendingDocRef.current = null;
        }
      }, 1500);
    }
  };

  // Create new note
  const handleCreateNote = (template = null, targetTag = null) => {
    flushPendingPush();

    const placeholderDoc = docs.find(
      d => (d.id === WELCOME_DOC_ID || d.id === 'welcome-doc') && d.title === 'Welcome to HabiTick Docs'
    );
    if (placeholderDoc && pendingDocRef.current?.id === placeholderDoc.id) {
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      pendingDocRef.current = null;
    }

    const tagToUse = targetTag || (template ? template.tag : (selectedTag !== 'All' ? selectedTag : 'General'));

    const newDoc = {
      id: crypto.randomUUID(),
      user_id: session?.user?.id || null,
      title: template ? template.title : 'Untitled Note',
      content: template ? template.content : '',
      tag: tagToUse,
      is_pinned: false,
      is_archived: false,
      word_count: template ? template.content.trim().split(/\s+/).filter(Boolean).length : 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    setDocs(prev => {
      const filtered = placeholderDoc ? prev.filter(d => d.id !== placeholderDoc.id) : prev;
      const next = [newDoc, ...filtered];
      saveLocalDocs(next);
      return next;
    });
    setCurrentDocId(newDoc.id);
    queueSync(newDoc, 'upsert');

    if (placeholderDoc && session?.user?.id) {
      if (navigator.onLine) {
        deleteDocFromSupabase(placeholderDoc.id, session.user.id);
      } else {
        queueSync(placeholderDoc, 'delete');
      }
    }

    if (!session?.user?.id) {
      setSyncStatus('guest');
    } else if (!navigator.onLine) {
      setSyncStatus('offline_saved');
    } else {
      setSyncStatus('saving');
      pushDocToSupabase(newDoc, session.user.id, setSyncStatus);
    }

    setShowTemplatesModal(false);
    setTimeout(() => {
      editorRef.current?.focus();
    }, 80);
  };

  // Update any document (e.g. folder tag, pin status, or title from File Manager)
  const handleUpdateDoc = (id, updates) => {
    setDocs(prev => {
      const next = prev.map(d => {
        if (d.id !== id) return d;
        const updated = buildUpdatedDoc(d, updates);
        if (pendingDocRef.current?.id === id) {
          pendingDocRef.current = updated;
        }
        queueSync(updated, 'upsert');
        if (session?.user?.id && navigator.onLine) {
          pushDocToSupabase(updated, session.user.id, setSyncStatus);
        }
        return updated;
      });
      saveLocalDocs(next);
      return next;
    });
  };

  // Delete note (direct row deletion, 0 unnecessary pulls)
  const handleDeleteNote = (id) => {
    if (pendingDocRef.current?.id === id) {
      if (syncTimeoutRef.current) clearTimeout(syncTimeoutRef.current);
      pendingDocRef.current = null;
    }

    setDocs(prev => {
      const next = prev.filter(d => d.id !== id);
      const fallback = next.length > 0 ? next : [DEFAULT_DOC];
      saveLocalDocs(fallback);
      if (currentDocId === id) {
        setCurrentDocId(fallback[0].id);
      }
      return fallback;
    });

    if (session?.user?.id) {
      if (navigator.onLine) {
        deleteDocFromSupabase(id, session.user.id);
      } else {
        const toDelete = docs.find(d => d.id === id);
        if (toDelete) queueSync(toDelete, 'delete');
      }
    }
    setDeleteConfirmId(null);
  };

  // --- Sidebar Note Context Menu, Rename, Delete, Pin & Duplicate Handlers ---

  // Dismiss context menu on outside click, Escape, resize or scroll
  useEffect(() => {
    if (!noteContextMenu) return;

    const handlePointerDown = (e) => {
      if (!e.target.closest?.('.ht-context-menu')) {
        setNoteContextMenu(null);
      }
    };

    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setNoteContextMenu(null);
      }
    };

    const handleDismiss = () => {
      setNoteContextMenu(null);
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    window.addEventListener('resize', handleDismiss);
    window.addEventListener('scroll', handleDismiss, true);

    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('resize', handleDismiss);
      window.removeEventListener('scroll', handleDismiss, true);
    };
  }, [noteContextMenu]);

  // Focus and select input on Rename Modal open
  useEffect(() => {
    if (renameModalDoc && renameModalInputRef.current) {
      setTimeout(() => {
        renameModalInputRef.current?.focus();
        renameModalInputRef.current?.select();
      }, 40);
    }
  }, [renameModalDoc]);

  // Keyboard shortcut listener for Rename Modal (Escape to cancel)
  useEffect(() => {
    if (!renameModalDoc) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setRenameModalDoc(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [renameModalDoc]);

  // Keyboard listener for Delete Modal (Escape to cancel, Enter to confirm)
  useEffect(() => {
    if (!deleteModalDoc) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setDeleteModalDoc(null);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        handleDeleteNote(deleteModalDoc.id);
        setDeleteModalDoc(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [deleteModalDoc]);

  // Focus and select input on Inline Rename
  useEffect(() => {
    if (inlineRenamingId && inlineRenameInputRef.current) {
      inlineRenameInputRef.current.focus();
      inlineRenameInputRef.current.select();
    }
  }, [inlineRenamingId]);

  const handleNoteContextMenu = (e, doc) => {
    e.preventDefault();
    e.stopPropagation();

    const menuWidth = 195;
    const menuHeight = 200;

    let x = e.clientX;
    let y = e.clientY;

    if (x + menuWidth > window.innerWidth) {
      x = window.innerWidth - menuWidth - 12;
    }
    if (y + menuHeight > window.innerHeight) {
      y = window.innerHeight - menuHeight - 12;
    }

    setNoteContextMenu({
      doc,
      x: Math.max(12, x),
      y: Math.max(12, y)
    });
  };

  const handleOpenNoteMenuFromButton = (e, doc) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const menuWidth = 195;
    const menuHeight = 200;

    let x = rect.right - menuWidth;
    let y = rect.bottom + 4;

    if (x < 12) x = rect.left;
    if (y + menuHeight > window.innerHeight) {
      y = rect.top - menuHeight - 4;
    }

    setNoteContextMenu({
      doc,
      x: Math.max(12, x),
      y: Math.max(12, y)
    });
  };

  // Mobile Long-Press Touch Handlers for iOS Safari and Android Chrome
  const handleTouchStart = (e, doc) => {
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    touchStartCoordsRef.current = { x: touch.clientX, y: touch.clientY };
    longPressTriggeredRef.current = false;

    if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);

    longPressTimerRef.current = setTimeout(() => {
      longPressTriggeredRef.current = true;
      ignoreNextClickRef.current = true;

      // Haptic vibration feedback on supported mobile devices
      if (typeof navigator !== 'undefined' && navigator.vibrate) {
        try { navigator.vibrate(40); } catch (err) {}
      }

      const menuWidth = Math.min(220, window.innerWidth - 24);
      const menuHeight = 210;

      let x = touch.clientX;
      let y = touch.clientY;

      if (x + menuWidth > window.innerWidth) {
        x = window.innerWidth - menuWidth - 12;
      }
      if (y + menuHeight > window.innerHeight) {
        y = window.innerHeight - menuHeight - 12;
      }

      setNoteContextMenu({
        doc,
        x: Math.max(12, x),
        y: Math.max(12, y)
      });
    }, 480);
  };

  const handleTouchMove = (e) => {
    if (!touchStartCoordsRef.current) return;
    const touch = e.touches[0];
    const dx = Math.abs(touch.clientX - touchStartCoordsRef.current.x);
    const dy = Math.abs(touch.clientY - touchStartCoordsRef.current.y);

    // Cancel long press if finger moved more than 9px (user is scrolling the notes list)
    if (dx > 9 || dy > 9) {
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
    }
  };

  const handleTouchEnd = (e) => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }

    if (longPressTriggeredRef.current) {
      if (e.cancelable) {
        e.preventDefault();
      }
      // Swallow the subsequent synthesized click event so note is not selected and sidebar stays open
      setTimeout(() => {
        ignoreNextClickRef.current = false;
        longPressTriggeredRef.current = false;
      }, 350);
    }
  };

  const handleStartRename = (doc) => {
    setNoteContextMenu(null);
    setRenameModalDoc(doc);
    setRenameTitleInput(doc.title || '');
  };

  const handleSaveRename = (e) => {
    if (e) e.preventDefault();
    if (!renameModalDoc) return;
    const finalTitle = renameTitleInput.trim() || 'Untitled Note';
    handleUpdateDoc(renameModalDoc.id, { title: finalTitle });
    setRenameModalDoc(null);
  };

  const handleStartInlineRename = (doc) => {
    setNoteContextMenu(null);
    setInlineRenamingId(doc.id);
    setInlineRenameTitle(doc.title || '');
  };

  const handleSaveInlineRename = (id) => {
    if (!inlineRenamingId) return;
    const finalTitle = inlineRenameTitle.trim() || 'Untitled Note';
    handleUpdateDoc(id, { title: finalTitle });
    setInlineRenamingId(null);
  };

  const handleStartDelete = (doc) => {
    setNoteContextMenu(null);
    setDeleteModalDoc(doc);
  };

  const handleDuplicateNote = (id) => {
    const docToDup = docs.find(d => d.id === id);
    if (!docToDup) return;
    const newDoc = {
      ...docToDup,
      id: crypto.randomUUID(),
      title: `${docToDup.title || 'Untitled Note'} (Copy)`,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    setDocs(prev => {
      const next = [newDoc, ...prev];
      saveLocalDocs(next);
      return next;
    });
    setCurrentDocId(newDoc.id);
    queueSync(newDoc, 'upsert');
    if (session?.user?.id && navigator.onLine) {
      pushDocToSupabase(newDoc, session.user.id, setSyncStatus);
    }
  };

  // Formatting helper
  const handleInsertFormat = (prefix, suffix = '') => {
    const textarea = editorRef.current;
    if (!textarea || !currentDoc) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    const selected = textarea.value.substring(start, end);
    const replacement = `${prefix}${selected || 'text'}${suffix}`;
    const newContent = textarea.value.substring(0, start) + replacement + textarea.value.substring(end);

    handleUpdateCurrentDoc({ content: newContent });

    setTimeout(() => {
      textarea.focus();
      textarea.setSelectionRange(start + prefix.length, start + prefix.length + (selected ? selected.length : 4));
    }, 20);
  };

  // Clean plain text without HTML tags for exports and reading stats
  const plainText = useMemo(() => {
    if (!currentDoc?.content) return '';
    return currentDoc.content.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }, [currentDoc?.content]);

  // Copy note content as clean text
  const handleCopyNote = () => {
    if (!currentDoc) return;
    navigator.clipboard.writeText(`${currentDoc.title}\n\n${plainText}`);
    setCopiedNotification(true);
    setTimeout(() => setCopiedNotification(false), 2000);
    setShowExportMenu(false);
  };

  // Export note as clean text file
  const handleExportMarkdown = () => {
    if (!currentDoc) return;
    const element = document.createElement('a');
    const file = new Blob([`# ${currentDoc.title}\n\n${plainText}`], { type: 'text/plain' });
    element.href = URL.createObjectURL(file);
    element.download = `${(currentDoc.title || 'note').toLowerCase().replace(/[^a-z0-9]/gi, '_')}.txt`;
    document.body.appendChild(element);
    element.click();
    document.body.removeChild(element);
    setShowExportMenu(false);
  };

  // Print note to PDF
  const handlePrint = () => {
    setShowExportMenu(false);
    setTimeout(() => window.print(), 100);
  };

  // Theme switcher
  const toggleTheme = () => {
    const newTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(newTheme);
    if (session?.user?.id) {
      supabase.from('profiles').update({ theme: newTheme }).eq('id', session.user.id);
    }
  };

  // Filtered docs list
  const filteredDocs = useMemo(() => {
    return docs.filter(doc => {
      const matchesSearch = !searchQuery.trim() || 
        (doc.title && doc.title.toLowerCase().includes(searchQuery.toLowerCase())) ||
        (doc.content && doc.content.toLowerCase().includes(searchQuery.toLowerCase()));
      const matchesTag = selectedTag === 'All' || doc.tag === selectedTag;
      return matchesSearch && matchesTag;
    });
  }, [docs, searchQuery, selectedTag]);

  const pinnedDocs = useMemo(() => filteredDocs.filter(d => d.is_pinned), [filteredDocs]);
  const unpinnedDocs = useMemo(() => filteredDocs.filter(d => !d.is_pinned), [filteredDocs]);

  // Reading stats
  const words = currentDoc?.word_count || (plainText ? plainText.split(/\s+/).filter(Boolean).length : 0);
  const chars = plainText.length;
  const readingTimeMin = Math.max(1, Math.ceil(words / 200));

  // Dynamic font class
  const fontClass = fontFamily === 'serif' ? 'font-serif' : fontFamily === 'mono' ? 'font-mono' : 'font-sans';
  const fontSizePx = fontSize === 'small' ? '15px' : fontSize === 'large' ? '18px' : '16.5px';
  const lineHeightVal = fontSize === 'large' ? '1.8' : '1.75';

  return (
    <div className="ht-docs-container" data-docs-app data-theme={theme} style={{ display: 'flex', flexDirection: 'row', height: '100vh', width: '100vw', overflow: 'hidden' }}>
      {/* Mobile Drawer Backdrop */}
      {sidebarOpen && (
        <div 
          className="ht-sidebar-backdrop no-print" 
          onClick={() => setSidebarOpen(false)}
          title="Close sidebar"
        />
      )}

      {/* Desktop Left-Edge Hover Trigger (when collapsed) */}
      {!sidebarOpen && (
        <div 
          className="ht-sidebar-edge-trigger no-print" 
          onClick={() => setSidebarOpen(true)}
          onMouseEnter={() => {
            if (focusMode) setSidebarOpen(true);
          }}
          title="Expand sidebar (Ctrl+/ / ⌘/)"
        >
          <div className="ht-sidebar-edge-hint" />
        </div>
      )}

      {/* SIDEBAR */}
      <aside 
        className={`no-print ht-sidebar ${!sidebarOpen ? 'ht-sidebar-collapsed' : ''}`}
        aria-hidden={!sidebarOpen}
      >
        {/* Inner Fixed-Width Wrapper: ensures silky smooth slide in/out animations without content reflow */}
        <div className="ht-sidebar-inner">
          {/* Brand Header */}
          <div style={{ padding: '14px 16px', borderBottom: '1px solid var(--ht-border-subtle)' }}>
            <div className="ht-stagger-item ht-stagger-1" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <a 
                href={import.meta.env.VITE_HABITICK_APP_URL || (typeof window !== 'undefined' && window.location.search.includes('tab=docs') ? '/' : (typeof window !== 'undefined' && window.location.hostname.includes('habitick.app') ? 'https://app.habitick.app' : 'http://localhost:5173'))} 
                title="Return to HabiTick Tracker"
                style={{ textDecoration: 'none', display: 'flex', alignItems: 'center', gap: '10px' }}
              >
              <img 
                src="/habitick-blue-logo.png" 
                alt="HabiTick Logo" 
                style={{ width: "32px", height: "32px", borderRadius: "8px", objectFit: "contain" }} 
              />
              <div style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <span style={{ fontFamily: "'Syne', sans-serif", fontWeight: 800, fontSize: '20px', letterSpacing: '-0.02em', lineHeight: 1, color: 'var(--ht-text-primary)' }}>
                  HabiTick
                </span>
                <span style={{ fontSize: '9.5px', fontWeight: 700, color: '#2563eb', textTransform: 'uppercase', letterSpacing: '0.14em', lineHeight: 1, marginTop: '3px' }}>
                  Docs
                </span>
              </div>
            </a>
            <button
              onClick={() => setSidebarOpen(false)}
              title="Hide sidebar"
              style={{
                background: 'none',
                border: 'none',
                color: 'var(--ht-text-muted)',
                cursor: 'pointer',
                padding: '6px',
                borderRadius: '6px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect width="18" height="18" x="3" y="3" rx="2" />
                <path d="M9 3v18" />
              </svg>
            </button>
            </div>
          </div>

          {/* Search Bar directly below main header */}
          <div className="ht-stagger-item ht-stagger-2" style={{ padding: '12px 14px 6px' }}>
            <div className="ht-search-container">
              <svg className="ht-search-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input 
                id="doc-search-bar"
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Search notes (Cmd+K)..."
                className="ht-search-input"
              />
              {searchQuery ? (
                <button
                  onClick={() => setSearchQuery('')}
                  className="ht-search-clear-btn"
                  title="Clear search"
                  type="button"
                >
                  ×
                </button>
              ) : (
                <span className="ht-search-kbd">⌘K</span>
              )}
            </div>
          </div>

          {/* Primary Action & Secondary Tools */}
          <div className="ht-stagger-item ht-stagger-3" style={{ padding: '4px 14px 8px' }}>
            {/* Full-width primary action button */}
            <button
              onClick={() => handleCreateNote()}
              className="ht-btn-new-note"
              title="Create a new note"
              type="button"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              <span>New Note</span>
            </button>

            {/* Secondary Action Row: Finder & Templates */}
            <div style={{ display: 'flex', gap: '6px', marginTop: '8px' }}>
              <button
                onClick={() => setIsFileManagerOpen(true)}
                title="Open macOS File Manager (⌘O)"
                className="ht-btn-secondary-tool"
                style={{ flex: 1 }}
                type="button"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                </svg>
                <span>Finder</span>
                <span className="ht-kbd-badge">⌘O</span>
              </button>

              <button
                onClick={() => setShowTemplatesModal(true)}
                title="Starter note templates"
                className="ht-btn-secondary-tool"
                style={{ flex: 1 }}
                type="button"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                  <rect width="18" height="18" x="3" y="3" rx="2" />
                  <path d="M3 9h18" />
                  <path d="M9 21V9" />
                </svg>
                <span>Templates</span>
              </button>
            </div>
          </div>

          {/* Tag Filter Pills */}
          <div className="ht-stagger-item ht-stagger-3" style={{ padding: '2px 14px 10px' }}>
            <div className="ht-tag-scroll-wrapper">
              <div
                ref={tagScrollRef}
                className="ht-tag-scroll-list"
              >
                {DEFAULT_TAGS.map(tag => {
                  const isActive = selectedTag === tag;
                  return (
                    <button
                      key={tag}
                      onClick={() => setSelectedTag(tag)}
                      type="button"
                      className={`ht-tag-pill ${isActive ? 'ht-tag-pill-active' : ''}`}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Notes List */}
          <div className="ht-stagger-item ht-stagger-4" style={{ flex: 1, overflowY: 'auto', padding: '2px 12px 16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {filteredDocs.length === 0 ? (
              <div style={{ padding: '36px 16px', textAlign: 'center', color: 'var(--ht-text-muted)', fontSize: '12.5px' }}>
                No notes found.<br />
                <button 
                  onClick={() => handleCreateNote()}
                  style={{ marginTop: '10px', background: 'none', border: 'none', color: '#2563eb', fontWeight: 600, cursor: 'pointer', fontSize: '12.5px' }}
                >
                  + Create Note
                </button>
              </div>
            ) : (
              <>
                {/* Pinned Section */}
                {pinnedDocs.length > 0 && (
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '10.5px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--ht-text-muted)', padding: '2px 6px 6px' }}>
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: '#2563eb' }}>
                        <line x1="12" y1="17" x2="12" y2="22" />
                        <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.89A2 2 0 0 1 15 10.77V5a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v5.77a2 2 0 0 1-1.11 1.79l-1.78.89A2 2 0 0 0 5 15.24Z" />
                      </svg>
                      <span>Pinned</span>
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {pinnedDocs.map(doc => renderDocListItem(doc))}
                    </div>
                  </div>
                )}

                {/* Unpinned Notes Section */}
                {unpinnedDocs.length > 0 && (
                  <div>
                    <div style={{ fontSize: '10.5px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: 'var(--ht-text-muted)', padding: '2px 6px 6px' }}>
                      {selectedTag === 'All' ? 'Notes' : `${selectedTag} Notes`} ({unpinnedDocs.length})
                    </div>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {unpinnedDocs.map(doc => renderDocListItem(doc))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Sidebar Footer: Profile Card matching HabiTick Main */}
          <div 
            ref={profileContainerRef}
            className="ht-stagger-item ht-stagger-5 ht-sidebar-footer" 
            style={{ 
              zIndex: showProfileMenu ? 101 : 1
            }}
          >
            {session?.user ? (
              <>
                {/* Invisible Click-off Backdrop */}
                {showProfileMenu && (
                  <div
                    aria-hidden="true"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowProfileMenu(false);
                    }}
                    style={{
                      position: 'fixed',
                      inset: 0,
                      zIndex: 99,
                      background: 'transparent',
                      cursor: 'default'
                    }}
                  />
                )}

                {/* Profile Card Button */}
                <button 
                  onClick={() => setShowProfileMenu(prev => !prev)}
                  style={{ 
                    display: 'flex', 
                    alignItems: 'center', 
                    gap: '10px', 
                    background: showProfileMenu ? 'var(--ht-bg-card-subtle)' : 'rgba(255, 255, 255, 0.02)', 
                    border: showProfileMenu ? '1px solid var(--ht-accent)' : '1px solid var(--ht-border-card)', 
                    borderRadius: '12px', 
                    padding: '9px 12px', 
                    cursor: 'pointer', 
                    width: '100%', 
                    transition: 'all 0.18s ease',
                    outline: 'none',
                    boxSizing: 'border-box',
                    position: 'relative',
                    zIndex: showProfileMenu ? 102 : 'auto',
                    boxShadow: showProfileMenu ? '0 0 0 2px var(--ht-accent-subtle)' : 'none'
                  }}
                  onMouseEnter={e => {
                    if (!showProfileMenu) {
                      e.currentTarget.style.borderColor = 'rgba(37, 99, 235, 0.4)';
                      e.currentTarget.style.background = 'var(--ht-bg-card-subtle)';
                    }
                  }}
                  onMouseLeave={e => {
                    if (!showProfileMenu) {
                      e.currentTarget.style.borderColor = 'var(--ht-border-card)';
                      e.currentTarget.style.background = 'rgba(255, 255, 255, 0.02)';
                    }
                  }}
                >
                  {/* Avatar Photo or Initial */}
                  {userProfile?.avatar_url || session?.user?.user_metadata?.avatar_url ? (
                    <img 
                      src={userProfile?.avatar_url || session?.user?.user_metadata?.avatar_url} 
                      alt="avatar" 
                      style={{ width: '28px', height: '28px', borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} 
                    />
                  ) : (
                    <div style={{ width: '28px', height: '28px', borderRadius: '50%', background: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: "'Syne', sans-serif", fontWeight: 800, fontSize: '12px', color: '#fff', flexShrink: 0 }}>
                      {(userProfile?.username || session?.user?.user_metadata?.username || session.user.email || '?')[0].toUpperCase()}
                    </div>
                  )}

                  {/* Username */}
                  <span style={{ color: 'var(--ht-text-primary)', fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, textAlign: 'left' }}>
                    {userProfile?.username || session?.user?.user_metadata?.username || session?.user?.user_metadata?.full_name || session.user.email?.split('@')[0]}
                  </span>

                  {/* Standardized SVG Gear Settings Icon with subtle rotation when active */}
                  <span style={{ 
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: showProfileMenu ? 'var(--ht-accent)' : 'var(--ht-text-muted)', 
                    flexShrink: 0,
                    transform: showProfileMenu ? 'rotate(45deg)' : 'none',
                    transition: 'transform 0.22s cubic-bezier(0.16, 1, 0.3, 1), color 0.18s ease'
                  }}>
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="3" />
                      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
                    </svg>
                  </span>
                </button>

              {/* Profile Dropdown / Actions Popover */}
              {showProfileMenu && (
                <div
                  className="ht-profile-popover"
                  style={{
                    position: 'absolute',
                    bottom: '72px',
                    left: '12px',
                    right: '12px',
                    background: 'var(--ht-bg-sidebar)',
                    backdropFilter: 'blur(16px)',
                    WebkitBackdropFilter: 'blur(16px)',
                    border: '1px solid var(--ht-border-card)',
                    borderRadius: '14px',
                    padding: '8px',
                    boxShadow: '0 16px 36px -4px rgba(0,0,0,0.45), 0 0 0 1px rgba(255,255,255,0.04)',
                    zIndex: 102,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '4px'
                  }}
                  onClick={e => e.stopPropagation()}
                >
                  {/* Header info with mini avatar & email */}
                  <div style={{ padding: '8px 10px', borderBottom: '1px solid var(--ht-border-subtle)', marginBottom: '4px', display: 'flex', alignItems: 'center', gap: '9px' }}>
                    {userProfile?.avatar_url || session?.user?.user_metadata?.avatar_url ? (
                      <img 
                        src={userProfile?.avatar_url || session?.user?.user_metadata?.avatar_url} 
                        alt="avatar" 
                        style={{ width: '28px', height: '28px', borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }} 
                      />
                    ) : (
                      <div style={{ width: '28px', height: '28px', borderRadius: '50%', background: '#2563eb', display: 'flex', alignItems: 'center', justifyContent: 'center', fontFamily: "'Syne', sans-serif", fontWeight: 800, fontSize: '11px', color: '#fff', flexShrink: 0 }}>
                        {(userProfile?.username || session?.user?.user_metadata?.username || session.user.email || '?')[0].toUpperCase()}
                      </div>
                    )}
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontWeight: 700, fontSize: '13px', color: 'var(--ht-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {userProfile?.username || session?.user?.user_metadata?.username || 'HabiTick User'}
                      </div>
                      <div style={{ fontSize: '11px', color: 'var(--ht-text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {session.user.email}
                      </div>
                    </div>
                  </div>

                  {/* Link back to Habit Tracker */}
                  <a
                    href={import.meta.env.VITE_HABITICK_APP_URL || (typeof window !== 'undefined' && window.location.search.includes('tab=docs') ? '/' : (typeof window !== 'undefined' && window.location.hostname.includes('habitick.app') ? 'https://app.habitick.app' : 'http://localhost:5173'))}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 10px',
                      borderRadius: '8px',
                      color: 'var(--ht-accent, #3b82f6)',
                      fontSize: '12px',
                      fontWeight: 600,
                      textDecoration: 'none',
                      background: 'var(--ht-accent-subtle, rgba(37, 99, 235, 0.08))',
                      transition: 'background 0.15s ease, transform 0.15s ease'
                    }}
                    onMouseEnter={e => {
                      e.currentTarget.style.background = 'rgba(37, 99, 235, 0.16)';
                      e.currentTarget.style.transform = 'translateY(-1px)';
                    }}
                    onMouseLeave={e => {
                      e.currentTarget.style.background = 'var(--ht-accent-subtle, rgba(37, 99, 235, 0.08))';
                      e.currentTarget.style.transform = 'none';
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="m9 11 3 3L22 4" />
                        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
                      </svg>
                      <span>Open Habit Tracker</span>
                    </div>
                    <span style={{ fontSize: '13px' }}>↗</span>
                  </a>

                  {/* Sign Out Button with modern SVG logout icon */}
                  <button
                    onClick={handleSignOut}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      width: '100%',
                      padding: '8px 10px',
                      borderRadius: '8px',
                      border: 'none',
                      background: 'transparent',
                      color: '#ef4444',
                      fontSize: '12px',
                      fontWeight: 600,
                      cursor: 'pointer',
                      textAlign: 'left',
                      transition: 'background 0.15s ease, color 0.15s ease'
                    }}
                    onMouseEnter={e => e.currentTarget.style.background = 'rgba(239, 68, 68, 0.1)'}
                    onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                  >
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                      <polyline points="16 17 21 12 16 7" />
                      <line x1="21" y1="12" x2="9" y2="12" />
                    </svg>
                    <span>Sign Out</span>
                  </button>
                </div>
              )}

              {/* Made with ❤︎ by JKey */}
              <div style={{ textAlign: 'center', marginTop: '10px', fontSize: '10px', color: 'var(--ht-text-muted)', letterSpacing: '0.02em', userSelect: 'none', opacity: 0.7 }}>
                Made with ❤︎⁠ by {userProfile?.username || 'JKey'}
              </div>
            </>
          ) : (
            <button
              onClick={() => setIsAuthModalOpen(true)}
              style={{
                width: '100%',
                padding: '8px 10px',
                borderRadius: '8px',
                background: 'var(--ht-accent-subtle)',
                color: '#2563eb',
                border: '1px solid rgba(37,99,235,0.2)',
                fontWeight: 600,
                fontSize: '12px',
                cursor: 'pointer'
              }}
            >
              Sign In to Cloud Sync ☁️
            </button>
          )}
        </div>
        </div>
      </aside>

      {/* MAIN WRITING CANVAS */}
      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', overflow: 'hidden', position: 'relative' }}>
        {/* Top Navbar */}
        <header 
          className="no-print docs-top-header"
          style={{
            height: '52px',
            borderBottom: '1px solid var(--ht-border-card)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 20px',
            background: 'var(--ht-bg-base)',
            zIndex: 10
          }}
        >
          {/* Left: Sidebar toggle, Finder button & Sync badge */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', minWidth: 0 }}>
            {!sidebarOpen && (
              <button
                onClick={() => setSidebarOpen(true)}
                title="Show sidebar (Ctrl+/ / ⌘/)"
                style={{
                  background: 'none',
                  border: '1px solid var(--ht-border-card)',
                  color: 'var(--ht-text-muted)',
                  cursor: 'pointer',
                  padding: '5px 7px',
                  borderRadius: '7px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  transition: 'all 0.15s ease'
                }}
                onMouseEnter={e => {
                  e.currentTarget.style.color = 'var(--ht-text-primary)';
                  e.currentTarget.style.borderColor = 'rgba(37, 99, 235, 0.4)';
                  e.currentTarget.style.background = 'var(--ht-bg-card-subtle)';
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.color = 'var(--ht-text-muted)';
                  e.currentTarget.style.borderColor = 'var(--ht-border-card)';
                  e.currentTarget.style.background = 'none';
                }}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <rect width="18" height="18" x="3" y="3" rx="2" />
                  <path d="M9 3v18" />
                </svg>
              </button>
            )}

            {/* Quick macOS Finder Launch Button in Top Header */}
            <button
              onClick={() => setIsFileManagerOpen(true)}
              title="Open macOS File Manager (⌘O)"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                padding: '5px 10px',
                borderRadius: '8px',
                background: 'var(--ht-bg-card)',
                border: '1px solid var(--ht-border-card)',
                color: 'var(--ht-text-primary)',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
              onMouseEnter={e => e.currentTarget.style.borderColor = 'rgba(37, 99, 235, 0.4)'}
              onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--ht-border-card)'}
            >
              <span style={{ fontSize: '13px' }}>📁</span>
              <span>Files</span>
              <span style={{ fontSize: '10px', opacity: 0.6, marginLeft: '2px' }}>⌘O</span>
            </button>

            {/* Sync Status Badge */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: 'var(--ht-text-muted)' }}>
              {syncStatus === 'synced' && (
                <>
                  <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#22c55e' }} />
                  <span>Synced</span>
                </>
              )}
              {syncStatus === 'saving' && (
                <>
                  <span className="sync-pulse" style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#3b82f6' }} />
                  <span>Saving...</span>
                </>
              )}
              {syncStatus === 'syncing' && (
                <>
                  <span className="sync-pulse" style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#3b82f6' }} />
                  <span>Syncing...</span>
                </>
              )}
              {syncStatus === 'offline_saved' && (
                <>
                  <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#f59e0b' }} />
                  <span>Saved offline (will sync on WiFi)</span>
                </>
              )}
              {syncStatus === 'guest' && (
                <div
                  onClick={() => setIsAuthModalOpen(true)}
                  title="Click to sign in and sync notes across devices"
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}
                >
                  <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#a1a1aa' }} />
                  <span>Saved locally (Guest · click to sync)</span>
                </div>
              )}
              {syncStatus === 'table_missing' && (
                <div
                  title="The 'docs' table hasn't been created in Supabase SQL Editor yet. Run the SQL migration to enable cloud sync."
                  style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#f59e0b', cursor: 'help' }}
                >
                  <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#f59e0b' }} />
                  <span>Saved locally (DB table pending in Supabase)</span>
                </div>
              )}
              {syncStatus === 'sync_error' && (
                <>
                  <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#ef4444' }} />
                  <span>Saved locally (sync retry pending)</span>
                </>
              )}
            </div>
          </div>

          {/* Right: Clean, Minimalist Controls */}
          <div className="docs-header-controls" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {/* Focus Mode Toggle Button */}
            <button
              onClick={() => {
                const next = !focusMode;
                setFocusMode(next);
                localStorage.setItem('ht_docs_focus_mode', String(next));
                if (next && sidebarOpen && window.innerWidth >= 768) {
                  setSidebarOpen(false);
                }
              }}
              title={focusMode ? "Focus Mode active (Sidebar auto-collapses when typing · Ctrl+/ / ⌘/)" : "Enable Focus Mode (Auto-collapse sidebar while writing · Ctrl+/ / ⌘/)"}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                padding: '5px 9px',
                borderRadius: '8px',
                background: focusMode ? 'rgba(37, 99, 235, 0.12)' : 'var(--ht-bg-card)',
                border: `1px solid ${focusMode ? 'rgba(37, 99, 235, 0.5)' : 'var(--ht-border-card)'}`,
                color: focusMode ? '#3b82f6' : 'var(--ht-text-muted)',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'all 0.15s ease'
              }}
            >
              <span style={{ fontSize: '12px' }}>🎯</span>
              <span style={{ display: 'inline-block' }}>{focusMode ? 'Focus On' : 'Focus'}</span>
            </button>

            {/* Typography Switcher */}
            <div style={{ display: 'flex', background: 'var(--ht-bg-card)', borderRadius: '8px', border: '1px solid var(--ht-border-card)', padding: '2px' }}>
              <button
                onClick={() => { setFontFamily('sans'); localStorage.setItem('ht_docs_font', 'sans'); }}
                title="Sans (Modern Inter)"
                style={{
                  padding: '4px 8px',
                  borderRadius: '6px',
                  border: 'none',
                  background: fontFamily === 'sans' ? '#2563eb' : 'transparent',
                  color: fontFamily === 'sans' ? '#fff' : 'var(--ht-text-muted)',
                  fontSize: '11px',
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                Sans
              </button>
              <button
                onClick={() => { setFontFamily('serif'); localStorage.setItem('ht_docs_font', 'serif'); }}
                title="Serif (Newsreader)"
                style={{
                  padding: '4px 8px',
                  borderRadius: '6px',
                  border: 'none',
                  background: fontFamily === 'serif' ? '#2563eb' : 'transparent',
                  color: fontFamily === 'serif' ? '#fff' : 'var(--ht-text-muted)',
                  fontSize: '11px',
                  fontFamily: "'Newsreader', serif",
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                Serif
              </button>
              <button
                onClick={() => { setFontFamily('mono'); localStorage.setItem('ht_docs_font', 'mono'); }}
                title="Mono (JetBrains Mono)"
                style={{
                  padding: '4px 8px',
                  borderRadius: '6px',
                  border: 'none',
                  background: fontFamily === 'mono' ? '#2563eb' : 'transparent',
                  color: fontFamily === 'mono' ? '#fff' : 'var(--ht-text-muted)',
                  fontSize: '11px',
                  fontFamily: "'JetBrains Mono', monospace",
                  fontWeight: 600,
                  cursor: 'pointer'
                }}
              >
                Mono
              </button>
            </div>

            {/* Font Size Toggle */}
            <button
              onClick={() => {
                const nextSize = fontSize === 'small' ? 'medium' : fontSize === 'medium' ? 'large' : 'small';
                setFontSize(nextSize);
                localStorage.setItem('ht_docs_size', nextSize);
              }}
              title={`Font size: ${fontSize}`}
              style={{
                padding: '6px 10px',
                borderRadius: '8px',
                background: 'var(--ht-bg-card)',
                border: '1px solid var(--ht-border-card)',
                color: 'var(--ht-text-primary)',
                fontSize: '12px',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              Aa
            </button>

            {/* Theme Toggle */}
            <button
              onClick={toggleTheme}
              title={`Switch to ${theme === 'dark' ? 'Light' : 'Dark'} mode`}
              style={{
                padding: '6px 10px',
                borderRadius: '8px',
                background: 'var(--ht-bg-card)',
                border: '1px solid var(--ht-border-card)',
                color: 'var(--ht-text-primary)',
                fontSize: '13px',
                cursor: 'pointer'
              }}
            >
              {theme === 'dark' ? '☀️' : '🌙'}
            </button>

            {/* Share / Export Menu */}
            <div style={{ position: 'relative' }}>
              <button
                onClick={() => setShowExportMenu(!showExportMenu)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '8px',
                  background: 'var(--ht-bg-card)',
                  border: '1px solid var(--ht-border-card)',
                  color: 'var(--ht-text-primary)',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '5px'
                }}
              >
                <span>Export</span>
                <span style={{ fontSize: '9px' }}>▼</span>
              </button>

              {showExportMenu && (
                <div 
                  style={{
                    position: 'absolute',
                    right: 0,
                    top: '36px',
                    width: '160px',
                    background: 'var(--ht-bg-card)',
                    border: '1px solid var(--ht-border-card)',
                    borderRadius: '10px',
                    boxShadow: '0 10px 25px rgba(0,0,0,0.3)',
                    padding: '6px',
                    zIndex: 100,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '2px'
                  }}
                >
                  <button onClick={handleCopyNote} style={exportMenuItemStyle}>
                    📋 {copiedNotification ? 'Copied!' : 'Copy to Clipboard'}
                  </button>
                  <button onClick={handleExportMarkdown} style={exportMenuItemStyle}>
                    ⬇ Download Markdown
                  </button>
                  <button onClick={handlePrint} style={exportMenuItemStyle}>
                    🖨️ Print / PDF
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        {/* Granular Word/Docs Style Formatting Toolbar */}
        <FormattingToolbar
          onExecCommand={handleExecCommand}
          onApplyTextColor={handleApplyTextColor}
          onApplyHighlight={handleApplyHighlight}
          onApplyFontSize={handleApplyFontSize}
          onApplyBlock={handleApplyBlock}
          onInsertImage={() => fileInputRef.current?.click()}
          currentBlock={currentBlock}
        />
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          onChange={handleImageFileChange}
          style={{ display: 'none' }}
        />

        {/* Writing Canvas Container */}
        <div 
          className="docs-canvas-scroll"
          style={{
            flex: 1,
            overflowY: 'auto',
            display: 'flex',
            justifyContent: 'center',
            padding: '32px 24px 80px',
            background: 'var(--ht-canvas-bg)'
          }}
          onClick={() => setShowExportMenu(false)}
        >
          <div 
            className="canvas-container"
            style={{
              width: '100%',
              maxWidth: '740px',
              display: 'flex',
              flexDirection: 'column',
              gap: '12px'
            }}
          >
            {/* Note Title Input */}
            <input
              type="text"
              value={(currentDoc?.title === 'Untitled Note' && deriveAutoTitle(currentDoc?.content)) ? deriveAutoTitle(currentDoc?.content) : (currentDoc?.title || '')}
              onChange={e => handleUpdateCurrentDoc({ title: e.target.value })}
              placeholder="Untitled Note..."
              style={{
                width: '100%',
                background: 'transparent',
                border: 'none',
                outline: 'none',
                fontSize: '32px',
                fontWeight: 800,
                color: 'var(--ht-text-primary)',
                fontFamily: "'Syne', -apple-system, sans-serif",
                letterSpacing: '-0.02em',
                padding: '4px 0'
              }}
            />

            {/* Note Metadata Bar (Tags, Pin, Word Count, Delete) */}
            <div className="no-print" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', paddingBottom: '8px', borderBottom: '1px solid var(--ht-border-subtle)', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                {/* Tag Pill Select */}
                <select
                  value={currentDoc?.tag || 'General'}
                  onChange={e => handleUpdateCurrentDoc({ tag: e.target.value })}
                  style={{
                    padding: '3px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--ht-border-card)',
                    background: 'var(--ht-bg-card)',
                    color: 'var(--ht-text-primary)',
                    fontSize: '11px',
                    fontWeight: 600,
                    outline: 'none',
                    cursor: 'pointer'
                  }}
                >
                  {DEFAULT_TAGS.filter(t => t !== 'All').map(t => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>

                {/* Pin toggle */}
                <button
                  onClick={() => handleUpdateCurrentDoc({ is_pinned: !currentDoc?.is_pinned })}
                  style={{
                    padding: '3px 8px',
                    borderRadius: '6px',
                    border: '1px solid var(--ht-border-card)',
                    background: currentDoc?.is_pinned ? 'rgba(37,99,235,0.15)' : 'transparent',
                    color: currentDoc?.is_pinned ? '#2563eb' : 'var(--ht-text-muted)',
                    fontSize: '11px',
                    fontWeight: 600,
                    cursor: 'pointer'
                  }}
                >
                  📌 {currentDoc?.is_pinned ? 'Pinned' : 'Pin'}
                </button>

                {/* Subtitle reading stats */}
                <span style={{ fontSize: '11px', color: 'var(--ht-text-muted)', marginLeft: '4px' }}>
                  {words} words • {readingTimeMin} min read
                </span>
              </div>

              {/* Delete button */}
              <div>
                {deleteConfirmId === currentDoc?.id ? (
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button
                      onClick={() => handleDeleteNote(currentDoc.id)}
                      style={{
                        padding: '3px 8px',
                        borderRadius: '6px',
                        border: 'none',
                        background: '#ef4444',
                        color: '#fff',
                        fontSize: '11px',
                        fontWeight: 700,
                        cursor: 'pointer'
                      }}
                    >
                      Confirm Delete
                    </button>
                    <button
                      onClick={() => setDeleteConfirmId(null)}
                      style={{
                        padding: '3px 8px',
                        borderRadius: '6px',
                        border: '1px solid var(--ht-border-card)',
                        background: 'transparent',
                        color: 'var(--ht-text-muted)',
                        fontSize: '11px',
                        cursor: 'pointer'
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setDeleteConfirmId(currentDoc?.id)}
                    title="Delete note"
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--ht-text-muted)',
                      fontSize: '12px',
                      cursor: 'pointer',
                      padding: '4px'
                    }}
                  >
                    🗑️
                  </button>
                )}
              </div>
            </div>

            {/* Note Body ContentEditable Canvas */}
            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              onInput={handleEditorInput}
              onPaste={handleEditorPaste}
              onClick={handleEditorClick}
              onPointerDown={handleEditorPointerDown}
              onDragOver={handleEditorDragOver}
              onDragLeave={handleEditorDragLeave}
              onDrop={handleEditorDrop}
              data-placeholder="Start typing your notes, ideas, or study summary..."
              className={`note-editor ${fontClass}${isEditorDragOver ? ' ht-editor-dragover' : ''}`}
              style={{
                width: '100%',
                minHeight: '75vh',
                fontSize: fontSizePx,
                lineHeight: lineHeightVal,
                color: 'var(--ht-text-primary)',
                paddingTop: '8px'
              }}
            />

            {/* Floating Image Layout Toolbar & Corner Resize Handle */}
            {selectedImgState && (() => {
              const { rect, align, widthPct } = selectedImgState;
              const toolbarTop = rect.top > 56 ? rect.top - 44 : Math.min(window.innerHeight - 48, rect.bottom + 10);
              const toolbarLeft = Math.max(12, Math.min(window.innerWidth - 360, rect.left + rect.width / 2 - 175));
              return (
                <>
                  <div
                    className="ht-img-toolbar no-print"
                    style={{ top: `${toolbarTop}px`, left: `${toolbarLeft}px` }}
                    onMouseDown={e => e.preventDefault()}
                  >
                    {[
                      { id: 'left', label: 'L', title: 'Align left' },
                      { id: 'center', label: 'C', title: 'Center' },
                      { id: 'right', label: 'R', title: 'Align right' },
                      { id: 'float-left', label: '◧', title: 'Wrap text right' },
                      { id: 'float-right', label: '◨', title: 'Wrap text left' },
                    ].map(opt => (
                      <button
                        key={opt.id}
                        type="button"
                        className={`ht-img-tb-btn${align === opt.id ? ' active' : ''}`}
                        title={opt.title}
                        onClick={() => handleImageAlign(opt.id)}
                      >
                        {opt.label}
                      </button>
                    ))}
                    <div className="ht-img-tb-sep" />
                    {[35, 60, 85, 100].map(pct => (
                      <button
                        key={pct}
                        type="button"
                        className={`ht-img-tb-btn${Math.abs(widthPct - pct) <= 4 ? ' active' : ''}`}
                        title={`Set width to ${pct}%`}
                        onClick={() => handleImageWidthPreset(pct)}
                      >
                        {pct === 100 ? 'Full' : `${pct}%`}
                      </button>
                    ))}
                    <div className="ht-img-tb-sep" />
                    <button type="button" className="ht-img-tb-btn" title="Move up" onClick={() => handleImageMove('up')}>↑</button>
                    <button type="button" className="ht-img-tb-btn" title="Move down" onClick={() => handleImageMove('down')}>↓</button>
                    <button type="button" className="ht-img-tb-btn" title="View fullscreen" onClick={() => handleOpenImageFullscreen()}>
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="15 3 21 3 21 9" />
                        <polyline points="9 21 3 21 3 15" />
                        <line x1="21" y1="3" x2="14" y2="10" />
                        <line x1="3" y1="21" x2="10" y2="14" />
                      </svg>
                    </button>
                    <button type="button" className="ht-img-tb-btn danger" title="Remove image" onClick={handleImageDelete}>✕</button>
                  </div>
                  <div
                    className="ht-img-resize-handle no-print"
                    style={{ top: `${rect.bottom}px`, left: `${rect.right}px` }}
                    title={`Drag to resize (${widthPct}%)`}
                    onPointerDown={handleStartImageResize}
                  />
                </>
              );
            })()}

            {dropLineStyle && (
              <div
                className="ht-img-drop-line no-print"
                style={{
                  top: `${dropLineStyle.top}px`,
                  left: `${dropLineStyle.left}px`,
                  width: `${dropLineStyle.width}px`,
                }}
              />
            )}

            {imgToast && (
              <div className="ht-img-toast no-print">
                <span style={{ width: '7px', height: '7px', borderRadius: '50%', background: '#3b82f6' }} />
                <span>{imgToast}</span>
              </div>
            )}

            {lightboxImg && (
              <div
                className="ht-img-lightbox no-print"
                onClick={() => setLightboxImg(null)}
                onWheel={(e) => {
                  e.preventDefault();
                  const delta = e.deltaY < 0 ? 0.2 : -0.2;
                  setLightboxZoom(prev => {
                    const next = Math.max(1, Math.min(5, Number((prev + delta).toFixed(2))));
                    if (next === 1) setLightboxPan({ x: 0, y: 0 });
                    return next;
                  });
                }}
              >
                <div
                  onClick={(e) => e.stopPropagation()}
                  style={{
                    position: 'fixed',
                    top: '18px',
                    left: '18px',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '4px',
                    padding: '4px 6px',
                    borderRadius: '10px',
                    background: 'rgba(24, 24, 27, 0.85)',
                    border: '1px solid rgba(255, 255, 255, 0.14)',
                    color: '#f4f4f5',
                    fontSize: '12px',
                    fontVariantNumeric: 'tabular-nums',
                    zIndex: 10051
                  }}
                >
                  <button
                    type="button"
                    className="ht-img-tb-btn"
                    style={{ color: '#f4f4f5' }}
                    title="Zoom out"
                    onClick={() => setLightboxZoom(prev => {
                      const next = Math.max(1, Number((prev - 0.5).toFixed(2)));
                      if (next === 1) setLightboxPan({ x: 0, y: 0 });
                      return next;
                    })}
                  >
                    −
                  </button>
                  <span style={{ minWidth: '42px', textAlign: 'center', fontWeight: 600 }}>
                    {Math.round(lightboxZoom * 100)}%
                  </span>
                  <button
                    type="button"
                    className="ht-img-tb-btn"
                    style={{ color: '#f4f4f5' }}
                    title="Zoom in"
                    onClick={() => setLightboxZoom(prev => Math.min(5, Number((prev + 0.5).toFixed(2))))}
                  >
                    +
                  </button>
                  {lightboxZoom > 1 && (
                    <button
                      type="button"
                      className="ht-img-tb-btn"
                      style={{ color: '#60a5fa', marginLeft: '2px' }}
                      onClick={() => {
                        setLightboxZoom(1);
                        setLightboxPan({ x: 0, y: 0 });
                      }}
                    >
                      Reset
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="ht-img-lightbox-close"
                  title="Close (Esc)"
                  onClick={(e) => {
                    e.stopPropagation();
                    setLightboxImg(null);
                  }}
                >
                  ✕
                </button>
                <img
                  src={lightboxImg.src}
                  alt={lightboxImg.alt}
                  className="ht-img-lightbox-img"
                  draggable={false}
                  style={{
                    transform: `translate(${lightboxPan.x}px, ${lightboxPan.y}px) scale(${lightboxZoom})`,
                    transition: lightboxPanRef.current ? 'none' : 'transform 0.16s ease-out',
                    cursor: lightboxZoom > 1 ? 'grab' : 'zoom-in',
                  }}
                  onClick={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    if (lightboxZoom > 1) {
                      setLightboxZoom(1);
                      setLightboxPan({ x: 0, y: 0 });
                    } else {
                      setLightboxZoom(2);
                    }
                  }}
                  onPointerDown={(e) => {
                    if (lightboxZoom <= 1) return;
                    e.stopPropagation();
                    e.currentTarget.setPointerCapture?.(e.pointerId);
                    lightboxPanRef.current = {
                      startX: e.clientX,
                      startY: e.clientY,
                      origX: lightboxPan.x,
                      origY: lightboxPan.y,
                    };
                  }}
                  onPointerMove={(e) => {
                    const p = lightboxPanRef.current;
                    if (!p) return;
                    setLightboxPan({
                      x: p.origX + (e.clientX - p.startX),
                      y: p.origY + (e.clientY - p.startY),
                    });
                  }}
                  onPointerUp={() => {
                    lightboxPanRef.current = null;
                  }}
                />
                {lightboxImg.caption && (
                  <div className="ht-img-lightbox-caption" onClick={(e) => e.stopPropagation()}>
                    {lightboxImg.caption}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Live Bottom Stats Bar */}
        <footer 
          className="no-print docs-footer"
          style={{
            height: '32px',
            borderTop: '1px solid var(--ht-border-card)',
            background: 'var(--ht-bg-base)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '0 20px',
            fontSize: '11px',
            color: 'var(--ht-text-muted)'
          }}
        >
          <div>
            <span>{words} words</span>
            <span style={{ margin: '0 8px' }}>•</span>
            <span>{chars} characters</span>
            <span style={{ margin: '0 8px' }}>•</span>
            <span>{readingTimeMin} min read</span>
          </div>
          <div>
            <span>Markdown supported (# Heading, - List, - [ ] Task)</span>
          </div>
        </footer>
      </main>

      {/* TEMPLATES MODAL */}
      {showTemplatesModal && (
        <div 
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(0,0,0,0.65)',
            backdropFilter: 'blur(5px)',
            zIndex: 9999,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px'
          }}
          onClick={() => setShowTemplatesModal(false)}
        >
          <div 
            style={{
              width: '100%',
              maxWidth: '600px',
              background: 'var(--ht-bg-card)',
              border: '1px solid var(--ht-border-card)',
              borderRadius: '20px',
              padding: '24px',
              maxHeight: '85vh',
              overflowY: 'auto'
            }}
            onClick={e => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '18px' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '18px', fontWeight: 800, color: 'var(--ht-text-primary)' }}>
                  Student & Writer Templates
                </h3>
                <p style={{ margin: '4px 0 0', fontSize: '12px', color: 'var(--ht-text-muted)' }}>
                  Pre-structured notes designed for high-yield recall and zero blank-page hesitation.
                </p>
              </div>
              <button
                onClick={() => setShowTemplatesModal(false)}
                style={{ background: 'none', border: 'none', color: 'var(--ht-text-muted)', fontSize: '20px', cursor: 'pointer' }}
              >
                ✕
              </button>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '12px' }}>
              {NOTE_TEMPLATES.map(tmpl => (
                <div
                  key={tmpl.id}
                  onClick={() => handleCreateNote(tmpl)}
                  style={{
                    padding: '14px',
                    borderRadius: '12px',
                    background: 'var(--ht-bg-card-subtle)',
                    border: '1px solid var(--ht-border-card)',
                    cursor: 'pointer',
                    transition: 'all 0.15s ease'
                  }}
                  onMouseEnter={e => {
                    e.currentTarget.style.borderColor = '#2563eb';
                    e.currentTarget.style.transform = 'translateY(-2px)';
                  }}
                  onMouseLeave={e => {
                    e.currentTarget.style.borderColor = 'var(--ht-border-card)';
                    e.currentTarget.style.transform = 'none';
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                    <span style={{ fontSize: '20px' }}>{tmpl.emoji}</span>
                    <span style={{ fontWeight: 700, fontSize: '14px', color: 'var(--ht-text-primary)' }}>{tmpl.label}</span>
                    <span style={{ marginLeft: 'auto', fontSize: '10px', background: 'var(--ht-accent-subtle)', color: '#2563eb', padding: '2px 6px', borderRadius: '4px', fontWeight: 600 }}>
                      {tmpl.tag}
                    </span>
                  </div>
                  <p style={{ margin: 0, fontSize: '12px', color: 'var(--ht-text-muted)', lineHeight: '1.4' }}>
                    {tmpl.description}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* MACOS FINDER FILE MANAGER MODAL */}
      <FileManagerModal
        isOpen={isFileManagerOpen}
        onClose={() => setIsFileManagerOpen(false)}
        docs={docs}
        currentDocId={currentDocId}
        onSelectDoc={handleSelectDoc}
        onCreateDoc={(template, targetTag) => handleCreateNote(template, targetTag)}
        onDeleteDoc={handleDeleteNote}
        onUpdateDoc={handleUpdateDoc}
        theme={theme}
      />

      {/* AUTH MODAL */}
      <AuthModal
        isOpen={isAuthModalOpen}
        onClose={() => setIsAuthModalOpen(false)}
        onAuthSuccess={(newSession) => {
          setSession(newSession);
          if (newSession?.user?.id) {
            fetchUserProfile(newSession.user.id);
            syncWithSupabase(newSession.user.id, setSyncStatus).then(merged => {
              if (merged && merged.length > 0) setDocs(merged);
            });
          }
        }}
      />

      {/* SIDEBAR NOTE RIGHT-CLICK CONTEXT MENU */}
      {noteContextMenu && (
        <div
          className="ht-context-menu"
          style={{
            left: `${noteContextMenu.x}px`,
            top: `${noteContextMenu.y}px`
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div className="ht-context-menu-header">
            <span>📝</span>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {getDocDisplayTitle(noteContextMenu.doc)}
            </span>
          </div>

          <div className="ht-context-menu-divider" />

          {/* RENAME */}
          <button
            type="button"
            className="ht-context-menu-item"
            onClick={() => handleStartRename(noteContextMenu.doc)}
          >
            <div className="ht-context-menu-item-content">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
                <path d="m15 5 4 4" />
              </svg>
              <span>Rename</span>
            </div>
            <span className="ht-context-menu-item-shortcut">↵</span>
          </button>

          {/* PIN / UNPIN */}
          <button
            type="button"
            className="ht-context-menu-item"
            onClick={() => {
              handleUpdateDoc(noteContextMenu.doc.id, { is_pinned: !noteContextMenu.doc.is_pinned });
              setNoteContextMenu(null);
            }}
          >
            <div className="ht-context-menu-item-content">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="12" y1="17" x2="12" y2="22" />
                <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.89A2 2 0 0 1 15 10.77V5a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v5.77a2 2 0 0 1-1.11 1.79l-1.78.89A2 2 0 0 0 5 15.24Z" />
              </svg>
              <span>{noteContextMenu.doc.is_pinned ? 'Unpin Note' : 'Pin Note'}</span>
            </div>
          </button>

          {/* DUPLICATE */}
          <button
            type="button"
            className="ht-context-menu-item"
            onClick={() => {
              handleDuplicateNote(noteContextMenu.doc.id);
              setNoteContextMenu(null);
            }}
          >
            <div className="ht-context-menu-item-content">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
              </svg>
              <span>Duplicate Note</span>
            </div>
          </button>

          <div className="ht-context-menu-divider" />

          {/* DELETE */}
          <button
            type="button"
            className="ht-context-menu-item ht-context-menu-item-danger"
            onClick={() => handleStartDelete(noteContextMenu.doc)}
          >
            <div className="ht-context-menu-item-content">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M3 6h18" />
                <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                <line x1="10" y1="11" x2="10" y2="17" />
                <line x1="14" y1="11" x2="14" y2="17" />
              </svg>
              <span>Delete Note</span>
            </div>
            <span className="ht-context-menu-item-shortcut" style={{ color: 'rgba(239, 68, 68, 0.7)' }}>⌫</span>
          </button>
        </div>
      )}

      {/* RENAME NOTE MODAL */}
      {renameModalDoc && (
        <div
          className="ht-modal-overlay"
          onClick={() => setRenameModalDoc(null)}
        >
          <div
            className="ht-modal-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
              <div style={{
                width: '42px',
                height: '42px',
                borderRadius: '10px',
                background: 'rgba(37, 99, 235, 0.12)',
                border: '1px solid rgba(37, 99, 235, 0.25)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#2563eb',
                fontSize: '18px',
                flexShrink: 0
              }}>
                ✏️
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--ht-text-primary)' }}>
                  Rename Note
                </h3>
                <p style={{ margin: '3px 0 0', fontSize: '12.5px', color: 'var(--ht-text-muted)' }}>
                  Enter a new title for this note
                </p>
              </div>
            </div>

            <form onSubmit={handleSaveRename} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <input
                ref={renameModalInputRef}
                type="text"
                value={renameTitleInput}
                onChange={(e) => setRenameTitleInput(e.target.value)}
                placeholder="Untitled Note..."
                autoFocus
                style={{
                  width: '100%',
                  padding: '10px 14px',
                  borderRadius: '10px',
                  border: '1.5px solid var(--ht-accent)',
                  background: 'var(--ht-bg-base)',
                  color: 'var(--ht-text-primary)',
                  fontSize: '14px',
                  fontWeight: 500,
                  outline: 'none',
                  boxSizing: 'border-box',
                  boxShadow: '0 0 0 3px var(--ht-accent-subtle)'
                }}
              />

              <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  onClick={() => setRenameModalDoc(null)}
                  style={{
                    padding: '8px 16px',
                    borderRadius: '8px',
                    border: '1px solid var(--ht-border-card)',
                    background: 'transparent',
                    color: 'var(--ht-text-secondary)',
                    fontSize: '13px',
                    fontWeight: 500,
                    cursor: 'pointer'
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  style={{
                    padding: '8px 18px',
                    borderRadius: '8px',
                    border: 'none',
                    background: 'var(--ht-accent)',
                    color: '#fff',
                    fontSize: '13px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    boxShadow: '0 2px 8px rgba(37, 99, 235, 0.35)'
                  }}
                >
                  Save Changes
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* DELETE NOTE CONFIRMATION MODAL */}
      {deleteModalDoc && (
        <div
          className="ht-modal-overlay"
          onClick={() => setDeleteModalDoc(null)}
        >
          <div
            className="ht-modal-dialog"
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <div style={{
                width: '42px',
                height: '42px',
                borderRadius: '10px',
                background: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.25)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: '#ef4444',
                fontSize: '18px',
                flexShrink: 0
              }}>
                🗑️
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <h3 style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: 'var(--ht-text-primary)' }}>
                  Delete Note
                </h3>
                <p style={{ margin: '4px 0 0', fontSize: '13px', color: 'var(--ht-text-muted)', lineHeight: 1.45 }}>
                  Are you sure you want to delete <strong style={{ color: 'var(--ht-text-primary)' }}>&ldquo;{getDocDisplayTitle(deleteModalDoc)}&rdquo;</strong>? This action cannot be undone.
                </p>
              </div>
            </div>

            <div style={{ display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '6px' }}>
              <button
                type="button"
                onClick={() => setDeleteModalDoc(null)}
                style={{
                  padding: '8px 16px',
                  borderRadius: '8px',
                  border: '1px solid var(--ht-border-card)',
                  background: 'transparent',
                  color: 'var(--ht-text-secondary)',
                  fontSize: '13px',
                  fontWeight: 500,
                  cursor: 'pointer'
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  handleDeleteNote(deleteModalDoc.id);
                  setDeleteModalDoc(null);
                }}
                style={{
                  padding: '8px 18px',
                  borderRadius: '8px',
                  border: 'none',
                  background: '#ef4444',
                  color: '#fff',
                  fontSize: '13px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  boxShadow: '0 2px 8px rgba(239, 68, 68, 0.35)'
                }}
              >
                Delete Note
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  function renderDocListItem(doc) {
    const isSelected = currentDocId === doc.id;
    const isContextMenuTarget = noteContextMenu?.doc?.id === doc.id;
    const displayTitle = getDocDisplayTitle(doc);
    const displaySnippet = getDocDisplaySnippet(doc);
    const relativeTime = formatRelativeTime(doc.updated_at || doc.created_at);

    return (
      <div
        key={doc.id}
        onClick={(e) => {
          if (ignoreNextClickRef.current || longPressTriggeredRef.current) {
            e.stopPropagation();
            e.preventDefault();
            return;
          }
          handleSelectDoc(doc.id);
          if (window.innerWidth < 768) {
            setSidebarOpen(false);
          }
        }}
        onContextMenu={(e) => handleNoteContextMenu(e, doc)}
        onTouchStart={(e) => handleTouchStart(e, doc)}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onTouchCancel={handleTouchEnd}
        className={`ht-note-card ${isSelected ? 'active' : ''} ${isContextMenuTarget ? 'context-active' : ''}`}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
          {inlineRenamingId === doc.id ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSaveInlineRename(doc.id);
              }}
              onClick={(e) => e.stopPropagation()}
              style={{ flex: 1, minWidth: 0, margin: 0 }}
            >
              <input
                ref={inlineRenameInputRef}
                type="text"
                value={inlineRenameTitle}
                onChange={(e) => setInlineRenameTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    isCancellingInlineRenameRef.current = true;
                    setInlineRenamingId(null);
                  }
                }}
                onBlur={() => {
                  if (isCancellingInlineRenameRef.current) {
                    isCancellingInlineRenameRef.current = false;
                    return;
                  }
                  handleSaveInlineRename(doc.id);
                }}
                className="ht-note-card-rename-input"
                autoFocus
              />
            </form>
          ) : (
            <span
              className="ht-note-card-title"
              onDoubleClick={(e) => {
                e.stopPropagation();
                handleStartInlineRename(doc);
              }}
              title="Right-click for options (or double-click to rename)"
            >
              {displayTitle}
            </span>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: '2px', flexShrink: 0 }}>
            {doc.is_pinned && (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: '#2563eb', flexShrink: 0 }} title="Pinned note">
                <line x1="12" y1="17" x2="12" y2="22" />
                <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.89A2 2 0 0 1 15 10.77V5a2 2 0 0 0-2-2h-2a2 2 0 0 0-2 2v5.77a2 2 0 0 1-1.11 1.79l-1.78.89A2 2 0 0 0 5 15.24Z" />
              </svg>
            )}
            <button
              type="button"
              className="ht-note-card-more-btn"
              onClick={(e) => handleOpenNoteMenuFromButton(e, doc)}
              title="Note actions"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="12" cy="12" r="2" />
                <circle cx="19" cy="12" r="2" />
                <circle cx="5" cy="12" r="2" />
              </svg>
            </button>
          </div>
        </div>
        <p className="ht-note-card-snippet">
          {displaySnippet}
        </p>
        <div className="ht-note-card-meta">
          <span>{relativeTime}</span>
          {doc.tag && doc.tag !== 'All' && doc.tag !== 'General' && (
            <span className="ht-note-card-tag-badge">
              {doc.tag}
            </span>
          )}
        </div>
      </div>
    );
  }
}

const exportMenuItemStyle = {
  padding: '8px 10px',
  borderRadius: '6px',
  border: 'none',
  background: 'transparent',
  color: 'var(--ht-text-primary)',
  fontSize: '12px',
  fontWeight: 500,
  textAlign: 'left',
  cursor: 'pointer',
  display: 'flex',
  alignItems: 'center',
  gap: '6px',
  transition: 'background 0.1s'
};
