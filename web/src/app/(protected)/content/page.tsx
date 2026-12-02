'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  ContentPost, AiImageGeneration, AiPrompt,
  getContentPosts, createContentPost, updateContentPost,
  deleteContentPost, generateContentPost, generateContentCampaign, uploadContentMedia,
  generateContentImage, getContentImageHistory, getContentImageUsage,
  getAiPrompts, getSettings,
  getBrandProfile, saveBrandProfile, type BrandProfile,
  API_URL,
} from '@/lib/api';
import { useLangCtx } from '@/lib/lang-context';
import { APP } from '@/lib/i18n/app';

// ── Helpers ───────────────────────────────────────────────────────────────────

function statusBadge(status: string, statusMap: Record<string, { label: string; color: string; bg: string }>) {
  const s = statusMap[status] ?? statusMap['draft'];
  return (
    <span style={{
      padding: '2px 8px', borderRadius: 99, fontSize: 11, fontWeight: 700,
      color: s.color, background: s.bg, border: `1px solid ${s.color}33`,
      display: 'inline-block', whiteSpace: 'nowrap',
    }}>{s.label}</span>
  );
}

function channelBadge(channel: string, channelMap: Record<string, { icon: string; label: string }>) {
  const c = channelMap[channel] ?? channelMap['other'];
  return <span style={{ fontSize: 12 }}>{c.icon} {c.label}</span>;
}

function fmtDate(dt: string | undefined, locale: string) {
  if (!dt) return '—';
  return new Date(dt).toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: '2-digit' });
}

// ── Live Preview Card ─────────────────────────────────────────────────────────

function PreviewCard({
  channel, title, body, tagInput, mediaUrl, altText, mediaType, brandName,
}: { channel: string; title: string; body: string; tagInput: string; mediaUrl?: string; altText?: string; mediaType?: string; brandName?: string }) {
  const { lang } = useLangCtx();
  const i = APP[lang];
  const brand = (brandName || '').trim();
  const brandHandle = brand ? brand.toLowerCase().replace(/[^a-z0-9]+/g, '') : 'tu_empresa';

  const CHANNELS = [
    { key: 'blog',      label: 'Blog',      icon: '✍️' },
    { key: 'instagram', label: 'Instagram', icon: '📸' },
    { key: 'facebook',  label: 'Facebook',  icon: '👥' },
    { key: 'linkedin',  label: 'LinkedIn',  icon: '💼' },
    { key: 'twitter',   label: 'Twitter/X', icon: '𝕏'  },
    { key: 'youtube',   label: 'YouTube',   icon: '▶️' },
    { key: 'other',     label: i.contentChannelOther, icon: '🌐' },
  ];
  const CHANNEL_MAP = Object.fromEntries(CHANNELS.map((c) => [c.key, c]));

  const tags = tagInput.split(',').map((t) => t.trim()).filter(Boolean);
  const hashtags = tags.map((t) => `#${t.replace(/\s+/g, '')}`).join(' ');
  const ch = CHANNEL_MAP[channel] ?? CHANNEL_MAP['other'];

  const cardBase: React.CSSProperties = {
    borderRadius: 14, overflow: 'hidden', boxShadow: '0 4px 20px rgba(0,0,0,0.12)',
    background: '#fff', maxWidth: 280, margin: '0 auto', fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  };

  // Instagram / Facebook preview
  if (channel === 'instagram' || channel === 'facebook') {
    return (
      <div style={cardBase}>
        {/* Header */}
        <div style={{ padding: '10px 14px', display: 'flex', alignItems: 'center', gap: 10, borderBottom: '1px solid #efefef' }}>
          <div style={{
            width: 34, height: 34, borderRadius: '50%', flexShrink: 0,
            background: channel === 'instagram'
              ? 'linear-gradient(135deg, #f09433 0%, #e6683c 25%, #dc2743 50%, #cc2366 75%, #bc1888 100%)'
              : 'linear-gradient(135deg, #1877F2 0%, #3b5998 100%)',
          }} />
          <div>
            <div style={{ fontWeight: 700, fontSize: 13, color: '#262626' }}>{brandHandle}</div>
            <div style={{ fontSize: 11, color: '#8e8e8e' }}>{brand || 'Tu empresa'}</div>
          </div>
          <div style={{ marginLeft: 'auto', fontSize: 18, color: '#262626' }}>•••</div>
        </div>
        {/* Image / Video */}
        {mediaUrl ? (
          mediaType === 'video' ? (
            <video src={mediaUrl} controls style={{ width: '100%', aspectRatio: '1/1', objectFit: 'cover', display: 'block', background: '#000' }} />
          ) : (
            <img src={mediaUrl} alt={altText ?? title} style={{ width: '100%', aspectRatio: '1/1', objectFit: 'cover', display: 'block' }} />
          )
        ) : (
          <div style={{
            width: '100%', aspectRatio: '1/1', background: '#f0f0f0',
            display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
            color: '#aaa', fontSize: 32,
          }}>
            <span>{ch.icon}</span>
            <span style={{ fontSize: 11, marginTop: 6, color: '#bbb' }}>Imagen / Video</span>
          </div>
        )}
        {/* Actions */}
        <div style={{ padding: '10px 14px 4px', display: 'flex', gap: 14, fontSize: 20, color: '#262626' }}>
          <span>🤍</span><span>💬</span><span>🔗</span>
          <span style={{ marginLeft: 'auto' }}>🔖</span>
        </div>
        {/* Caption */}
        <div style={{ padding: '4px 14px 14px', fontSize: 13, color: '#262626', lineHeight: 1.5 }}>
          {title && <span style={{ fontWeight: 700 }}>{title} </span>}
          {body
            ? <span style={{ whiteSpace: 'pre-wrap' }}>{body.slice(0, 220)}{body.length > 220 ? '…' : ''}</span>
            : <span style={{ color: '#aaa' }}>El contenido del post aparecerá aquí…</span>
          }
          {hashtags && (
            <div style={{ marginTop: 6, color: '#00376b', fontWeight: 500 }}>{hashtags}</div>
          )}
        </div>
      </div>
    );
  }

  // Twitter / X preview
  if (channel === 'twitter') {
    const text = body || 'El contenido de tu tweet aparecerá aquí…';
    const charCount = (title + ' ' + body).length;
    return (
      <div style={{ ...cardBase, padding: 16 }}>
        <div style={{ display: 'flex', gap: 10 }}>
          <div style={{ width: 40, height: 40, borderRadius: '50%', background: '#000', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: 16 }}>𝕏</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontWeight: 700, fontSize: 14, color: '#0f1419' }}>Tu Empresa</span>
              <span style={{ color: '#536471', fontSize: 13 }}>@tuempresa</span>
            </div>
            <div style={{ fontSize: 15, color: '#0f1419', whiteSpace: 'pre-wrap', marginTop: 4, lineHeight: 1.5 }}>
              {title && <strong>{title}</strong>}
              {title && body && '\n'}
              {text.slice(0, 280)}{text.length > 280 ? '…' : ''}
            </div>
            {hashtags && (
              <div style={{ marginTop: 6, color: '#1d9bf0', fontWeight: 500, fontSize: 13 }}>{hashtags.slice(0, 80)}</div>
            )}
            <div style={{ display: 'flex', gap: 20, marginTop: 12, color: '#536471', fontSize: 12 }}>
              <span>💬 0</span><span>🔄 0</span><span>❤️ 0</span>
              <span style={{ marginLeft: 'auto', color: charCount > 240 ? '#f4212e' : '#536471' }}>{charCount}/280</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // LinkedIn preview
  if (channel === 'linkedin') {
    return (
      <div style={cardBase}>
        <div style={{ padding: '14px 16px 10px', display: 'flex', gap: 10, alignItems: 'center' }}>
          <div style={{ width: 40, height: 40, borderRadius: 6, background: '#0a66c2', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontWeight: 700, fontSize: 14 }}>in</div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 13, color: '#000' }}>Tu Empresa</div>
            <div style={{ fontSize: 11, color: '#666' }}>Marketing · Seguir</div>
          </div>
        </div>
        {mediaUrl && (
          <img src={mediaUrl} alt={altText ?? title} style={{ width: '100%', maxHeight: 160, objectFit: 'cover', display: 'block' }} />
        )}
        <div style={{ padding: '0 16px 14px', fontSize: 13, color: '#000', lineHeight: 1.6 }}>
          {title && <div style={{ fontWeight: 700, marginBottom: 4 }}>{title}</div>}
          <div style={{ color: '#333', whiteSpace: 'pre-wrap' }}>
            {body
              ? body.slice(0, 300) + (body.length > 300 ? '…' : '')
              : <span style={{ color: '#aaa' }}>Tu contenido LinkedIn aparecerá aquí…</span>
            }
          </div>
          {hashtags && (
            <div style={{ marginTop: 8, color: '#0a66c2', fontWeight: 500, fontSize: 12 }}>{hashtags}</div>
          )}
        </div>
        <div style={{ borderTop: '1px solid #e0e0e0', padding: '8px 16px', display: 'flex', gap: 16, fontSize: 12, color: '#666' }}>
          <span>👍 Me gusta</span><span>💬 Comentar</span><span>🔗 Compartir</span>
        </div>
      </div>
    );
  }

  // YouTube preview
  if (channel === 'youtube') {
    return (
      <div style={cardBase}>
        <div style={{ background: '#0f0f0f', aspectRatio: '16/9', position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
          {mediaUrl
            ? <img src={mediaUrl} alt={altText ?? title} style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
            : <span style={{ color: '#fff', fontSize: 40 }}>▶️</span>
          }
          <div style={{ position: 'absolute', bottom: 6, right: 8, background: 'rgba(0,0,0,0.8)', color: '#fff', fontSize: 11, padding: '2px 6px', borderRadius: 3 }}>0:00</div>
        </div>
        <div style={{ padding: '12px 14px' }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: '#0f0f0f', lineHeight: 1.3 }}>
            {title || 'Título del video'}
          </div>
          <div style={{ fontSize: 12, color: '#606060', marginTop: 6 }}>Tu Canal • 0 visualizaciones • ahora</div>
          <div style={{ fontSize: 12, color: '#606060', marginTop: 8, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>
            {body ? body.slice(0, 200) + (body.length > 200 ? '…' : '') : <span style={{ color: '#aaa' }}>Descripción del video…</span>}
          </div>
          {hashtags && (
            <div style={{ marginTop: 6, color: '#065fd4', fontSize: 12, fontWeight: 500 }}>{hashtags}</div>
          )}
        </div>
      </div>
    );
  }

  // Blog / other preview
  return (
    <div style={{ ...cardBase, padding: 20 }}>
      <div style={{ fontSize: 10, fontWeight: 700, color: '#6b7280', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 8 }}>
        {ch.icon} {ch.label}
      </div>
      {mediaUrl && (
        <img src={mediaUrl} alt={altText ?? title} style={{ width: '100%', maxHeight: 140, objectFit: 'cover', borderRadius: 8, marginBottom: 10, display: 'block' }} />
      )}
      {title && <div style={{ fontSize: 18, fontWeight: 800, color: '#111827', lineHeight: 1.3, marginBottom: 10 }}>{title}</div>}
      <div style={{ fontSize: 13, color: '#374151', lineHeight: 1.7, whiteSpace: 'pre-wrap' }}>
        {body
          ? body.slice(0, 400) + (body.length > 400 ? '…' : '')
          : <span style={{ color: '#aaa' }}>El contenido del post aparecerá aquí…</span>
        }
      </div>
      {tags.length > 0 && (
        <div style={{ display: 'flex', gap: 6, marginTop: 12, flexWrap: 'wrap' }}>
          {tags.map((t) => (
            <span key={t} style={{ fontSize: 10, padding: '2px 8px', borderRadius: 99, background: '#eff6ff', color: '#2563eb', border: '1px solid #bfdbfe' }}>{t}</span>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Post Modal ────────────────────────────────────────────────────────────────

function PostModal({
  post,
  onClose,
  onSave,
}: {
  post: Partial<ContentPost> | null;
  onClose: () => void;
  onSave: (data: Partial<ContentPost>) => Promise<void>;
}) {
  const { lang } = useLangCtx();
  const i = APP[lang];

  const isOwner = typeof window !== 'undefined'
    ? (() => { try { return JSON.parse(localStorage.getItem('user') || '{}').role === 'owner'; } catch { return false; } })()
    : false;

  const STATUSES = [
    { key: 'draft',          label: i.contentStatusDraft,     color: '#6b7280', bg: '#f3f4f6' },
    { key: 'pending_review', label: i.contentStatusPending,   color: '#d97706', bg: '#fffbeb' },
    { key: 'approved',       label: i.contentStatusApproved,  color: '#2563eb', bg: '#eff6ff' },
    { key: 'published',      label: i.contentStatusPublished, color: '#16a34a', bg: '#f0fdf4' },
  ];

  const CHANNELS = [
    { key: 'blog',      label: 'Blog',      icon: '✍️' },
    { key: 'instagram', label: 'Instagram', icon: '📸' },
    { key: 'facebook',  label: 'Facebook',  icon: '👥' },
    { key: 'linkedin',  label: 'LinkedIn',  icon: '💼' },
    { key: 'twitter',   label: 'Twitter/X', icon: '𝕏'  },
    { key: 'youtube',   label: 'YouTube',   icon: '▶️' },
    { key: 'other',     label: i.contentChannelOther, icon: '🌐' },
  ];

  const STATUS_MAP  = Object.fromEntries(STATUSES.map((s) => [s.key, s]));
  const CHANNEL_MAP = Object.fromEntries(CHANNELS.map((c) => [c.key, c]));

  const isNew = !post?.id;
  const [title,        setTitle]       = useState(post?.title        ?? '');
  const [body,         setBody]        = useState(post?.body         ?? '');
  const [status,       setStatus]      = useState<ContentPost['status']>(post?.status ?? 'draft');
  const [channel,      setChannel]     = useState(post?.channel      ?? 'blog');
  const [crosspost,    setCrosspost]   = useState<string[]>(
    (post?.crosspostChannels ?? '').split(',').map((c) => c.trim()).filter(Boolean),
  );
  const [brandName,    setBrandName]   = useState('');
  useEffect(() => { getSettings().then((s) => setBrandName(s?.name ?? '')).catch(() => {}); }, []);
  const [tagInput,     setTagInput]    = useState((post?.tags ?? []).join(', '));
  const [assignedTo,   setAssignedTo]  = useState(post?.assignedTo   ?? '');
  const [assignedTeam, setAssignedTeam]= useState(post?.assignedTeam ?? '');
  const [scheduledAt,  setScheduledAt] = useState(
    post?.scheduledAt ? new Date(post.scheduledAt).toISOString().slice(0, 16) : '',
  );
  const [mediaUrl,    setMediaUrl]    = useState(post?.mediaUrl    ?? '');
  const [mediaType,   setMediaType]   = useState(post?.mediaType   ?? 'image');
  const [videoMode,   setVideoMode]   = useState(post?.videoMode   ?? 'reel');
  const [altText,     setAltText]     = useState(post?.altText     ?? '');
  const [mediaTab,    setMediaTab]    = useState<'upload' | 'url' | 'ai'>('upload');
  const [uploading,    setUploading]    = useState(false);
  const [uploadError,  setUploadError]  = useState('');
  // AI image generation
  const [imgPrompt,    setImgPrompt]    = useState('');
  const [imgProvider,  setImgProvider]  = useState('');   // '' = auto
  const [imgSize,      setImgSize]      = useState('1024x1024');
  const [imgStyle,     setImgStyle]     = useState('vivid');
  const [imgGenerating,    setImgGenerating]    = useState(false);
  const [imgError,         setImgError]         = useState('');
  const [imgPreview,       setImgPreview]       = useState('');
  const [imgProviderUsed,  setImgProviderUsed]  = useState('');
  const [imgUsage,     setImgUsage]     = useState<{ used: number; limit: number; hasAccess: boolean; availableProviders: string[] } | null>(null);
  const [imgHistory,   setImgHistory]   = useState<AiImageGeneration[]>([]);
  const [imgHistOpen,  setImgHistOpen]  = useState(false);
  const [saving,       setSaving]       = useState(false);
  const [error,        setError]        = useState('');
  const [aiOpen,      setAiOpen]      = useState(false);
  const [aiKw,        setAiKw]        = useState('');
  const [aiTone,      setAiTone]      = useState('profesional');
  const [aiLoading,      setAiLoading]      = useState(false);
  const [aiGenerated,    setAiGenerated]    = useState<boolean | null>(null);
  const [aiPromptName,   setAiPromptName]   = useState<string | undefined>(undefined);
  const [mktPrompts,     setMktPrompts]     = useState<AiPrompt[]>([]);
  const [selectedPromptId, setSelectedPromptId] = useState<string>('auto');
  const bodyRef  = useRef<HTMLTextAreaElement>(null);
  const fileRef  = useRef<HTMLInputElement>(null);

  // Load image usage when the AI tab is selected
  async function handleOpenAiImageTab() {
    setMediaTab('ai');
    setImgError('');
    if (!imgUsage) {
      try { setImgUsage(await getContentImageUsage()); } catch {}
    }
    // Pre-fill prompt from post title
    if (!imgPrompt && title.trim()) {
      setImgPrompt(title.trim());
    }
  }

  async function handleGenerateImage() {
    if (!imgPrompt.trim()) { setImgError(i.contentImgErrPrompt); return; }
    setImgGenerating(true); setImgError(''); setImgPreview(''); setImgProviderUsed('');
    try {
      const result = await generateContentImage({ prompt: imgPrompt, provider: isOwner ? (imgProvider || undefined) : undefined, size: imgSize, style: imgStyle });
      const fullUrl = `${API_URL}${result.url}`;
      setImgPreview(fullUrl);
      setImgProviderUsed(result.provider ?? '');
      // Auto-attach so the user doesn't lose the image by forgetting to click "Use".
      setMediaUrl(fullUrl);
      setMediaType('image');
      // Refresh usage count
      try { setImgUsage(await getContentImageUsage()); } catch {}
    } catch (err: any) {
      setImgError(err?.message ?? i.contentImgErrGeneric);
    } finally {
      setImgGenerating(false);
    }
  }

  function applyGeneratedImage() {
    if (!imgPreview) return;
    // Convert full API_URL to relative for storage — strip origin prefix
    const path = imgPreview.replace(API_URL, '');
    setMediaUrl(imgPreview);
    setMediaType('image');
    setImgPreview('');
    setMediaTab('upload'); // go back to normal tab
  }

  async function handleFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true); setUploadError('');
    try {
      const result = await uploadContentMedia(file);
      setMediaUrl(`${API_URL}${result.url}`);
      setMediaType(result.mediaType);
    } catch (err: unknown) {
      setUploadError(err instanceof Error ? err.message : i.error);
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  function clearMedia() {
    setMediaUrl('');
    setMediaType('image');
    setAltText('');
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim()) { setError(i.titleRequired); return; }
    setSaving(true); setError('');
    try {
      const tags = tagInput.split(',').map((t) => t.trim()).filter(Boolean);
      await onSave({
        title:        title.trim(),
        body:         body.trim() || undefined,
        status,
        channel,
        tags,
        scheduledAt:  scheduledAt ? new Date(scheduledAt).toISOString() : undefined,
        assignedTo:   assignedTo.trim()   || undefined,
        assignedTeam: assignedTeam.trim() || undefined,
        mediaUrl:     mediaUrl.trim()     || undefined,
        mediaType:    mediaUrl.trim() ? mediaType : undefined,
        videoMode:    mediaUrl.trim() && mediaType === 'video' ? videoMode : undefined,
        altText:      altText.trim()      || undefined,
        crosspostChannels: crosspost.filter((c) => c !== channel).join(','),
      });
      onClose();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : i.error);
    } finally {
      setSaving(false);
    }
  }

  async function handleGenerate() {
    if (!title.trim()) { setError(i.contentTitleFirst); return; }
    setAiLoading(true); setError('');
    try {
      // 'auto' = let backend pick the most-recent active marketing prompt; otherwise send specific ID
      const promptId = selectedPromptId === 'auto' ? undefined : selectedPromptId;
      const result = await generateContentPost({ title: title.trim(), channel, keywords: aiKw, tone: aiTone, promptId });
      setBody(result.body);
      setAiGenerated(result.aiGenerated ?? false);
      setAiPromptName(result.promptName);
      setAiOpen(false);
    } catch {
      setError(i.error);
    } finally {
      setAiLoading(false);
    }
  }

  function insertFormat(text: string) {
    const ta = bodyRef.current;
    if (!ta) return;
    const start = ta.selectionStart;
    const end   = ta.selectionEnd;
    const selected = body.slice(start, end);
    const insert = text.replace('texto', selected || 'texto');
    const next = body.slice(0, start) + insert + body.slice(end);
    setBody(next);
    setTimeout(() => { ta.focus(); ta.selectionStart = ta.selectionEnd = start + insert.length; }, 0);
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div
        className="modal"
        style={{ maxWidth: 1060, width: '96vw', maxHeight: '92vh', display: 'flex', flexDirection: 'column' }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="modal-header" style={{ flexShrink: 0 }}>
          <h2 className="modal-title">{isNew ? i.contentNewPost : i.contentEditPost}</h2>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', flex: 1, overflow: 'hidden' }}>
          {/* Two-column body */}
          <div className="modal-body content-editor-body" style={{ display: 'flex', gap: 0, padding: 0, flex: 1, overflow: 'hidden' }}>

            {/* ── LEFT: Form ─────────────────────────────────────────── */}
            <div className="content-editor-form" style={{ flex: 1, minWidth: 0, padding: '20px 20px 20px 24px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 14 }}>
              {error && <div className="error-msg">{error}</div>}

              {/* Title */}
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label">{i.titleLabel} *</label>
                <input
                  className="form-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  autoFocus
                />
              </div>

              {/* Channel + Status + Schedule */}
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <div className="form-group" style={{ flex: '1 1 120px', margin: 0 }}>
                  <label className="form-label">{i.channelLabel}</label>
                  <select className="form-input" value={channel} onChange={(e) => setChannel(e.target.value)}>
                    {CHANNELS.map((c) => (
                      <option key={c.key} value={c.key}>{c.icon} {c.label}</option>
                    ))}
                  </select>
                </div>
                <div className="form-group" style={{ flex: '1 1 130px', margin: 0 }}>
                  <label className="form-label">{i.status}</label>
                  <select className="form-input" value={status} onChange={(e) => setStatus(e.target.value as ContentPost['status'])}>
                    {STATUSES.map((s) => (
                      <option key={s.key} value={s.key}>{s.label}</option>
                    ))}
                  </select>
                </div>
                <div className="form-group" style={{ flex: '1 1 150px', margin: 0 }}>
                  <label className="form-label">{i.contentScheduleFor}</label>
                  <input
                    className="form-input"
                    type="datetime-local"
                    value={scheduledAt}
                    onChange={(e) => setScheduledAt(e.target.value)}
                  />
                </div>
              </div>

              {/* Cross-post: publish the same content to more networks at once */}
              {['instagram', 'facebook', 'twitter', 'linkedin'].filter((c) => c !== channel).length > 0 && (
                <div className="form-group" style={{ margin: 0 }}>
                  <label className="form-label">{lang === 'en' ? 'Also publish to' : 'Publicar también en'}</label>
                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', padding: '6px 0' }}>
                    {['instagram', 'facebook', 'twitter', 'linkedin'].filter((c) => c !== channel).map((c) => {
                      const meta = CHANNELS.find((x) => x.key === c);
                      const checked = crosspost.includes(c);
                      return (
                        <label key={c} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={(e) => setCrosspost((prev) => e.target.checked ? [...new Set([...prev, c])] : prev.filter((x) => x !== c))}
                          />
                          {meta?.icon} {meta?.label ?? c}
                        </label>
                      );
                    })}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {lang === 'en'
                      ? 'When approved, the same post is published to these channels too (each needs its connection active).'
                      : 'Al aprobar, el mismo post se publica también en estos canales (cada uno necesita su conexión activa).'}
                  </div>
                </div>
              )}

              {/* Assign */}
              <div style={{ display: 'flex', gap: 10 }}>
                <div className="form-group" style={{ flex: 1, margin: 0 }}>
                  <label className="form-label">{i.contentAssignTo}</label>
                  <input
                    className="form-input"
                    value={assignedTo}
                    onChange={(e) => setAssignedTo(e.target.value)}
                  />
                </div>
                <div className="form-group" style={{ flex: 1, margin: 0 }}>
                  <label className="form-label">{i.contentTeamLabel}</label>
                  <input
                    className="form-input"
                    value={assignedTeam}
                    onChange={(e) => setAssignedTeam(e.target.value)}
                  />
                </div>
              </div>

              {/* Body */}
              <div className="form-group" style={{ margin: 0, flex: 1, display: 'flex', flexDirection: 'column' }}>
                <label className="form-label">{i.contentLabel}</label>

                {/* Toolbar + AI toggle */}
                <div style={{
                  display: 'flex', gap: 4, padding: '4px 6px', flexWrap: 'wrap',
                  borderRadius: '6px 6px 0 0', border: '1px solid var(--border)',
                  borderBottom: 'none', background: 'var(--bg-secondary)', alignItems: 'center',
                }}>
                  {[
                    { label: 'N',  style: 'font-weight:bold',  text: '**texto**' },
                    { label: 'I',  style: 'font-style:italic', text: '_texto_' },
                    { label: 'H2', style: 'font-size:11px',    text: '## Título\n' },
                    { label: '—',  style: '',                  text: '\n---\n' },
                    { label: '• ', style: '',                  text: '\n- elemento\n' },
                    { label: '1.', style: '',                  text: '\n1. elemento\n' },
                  ].map((btn) => (
                    <button
                      key={btn.label}
                      type="button"
                      style={{
                        padding: '2px 7px', borderRadius: 4, border: '1px solid var(--border)',
                        background: 'var(--bg)', cursor: 'pointer', fontSize: 11, fontFamily: 'monospace',
                      }}
                      onClick={() => insertFormat(btn.text)}
                    >
                      <span style={btn.style ? Object.fromEntries(
                        btn.style.split(';').filter(Boolean).map((p) => {
                          const [k, v] = p.split(':');
                          return [k.trim().replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase()), v.trim()];
                        })
                      ) as React.CSSProperties : {}}>{btn.label}</span>
                    </button>
                  ))}

                  {/* AI generate button */}
                  <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
                    {aiGenerated === true && aiPromptName && (
                      <span title={`Prompt entrenado: "${aiPromptName}"`} style={{ fontSize: 10, padding: '2px 7px', borderRadius: 10, background: '#f0fdf4', color: '#16a34a', border: '1px solid #bbf7d0', fontWeight: 600, cursor: 'help', maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        🎯 {aiPromptName}
                      </span>
                    )}
                    {aiGenerated === true && !aiPromptName && (
                      <span style={{ fontSize: 10, padding: '2px 7px', borderRadius: 10, background: '#f5f3ff', color: '#7c3aed', border: '1px solid #ddd6fe', fontWeight: 600 }}>
                        ✨ IA generado
                      </span>
                    )}
                    {aiGenerated === false && (
                      <span title="Configura un proveedor de IA en Settings → Platform para usar generación real" style={{ fontSize: 10, padding: '2px 7px', borderRadius: 10, background: '#fef9c3', color: '#a16207', border: '1px solid #fde68a', fontWeight: 600, cursor: 'help' }}>
                        📋 Plantilla
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        const opening = !aiOpen;
                        setAiOpen(opening);
                        if (opening && mktPrompts.length === 0) {
                          getAiPrompts('marketing').then((list) => {
                            const active = list.filter((p) => p.is_active);
                            setMktPrompts(active);
                            if (active.length === 1) setSelectedPromptId(active[0].id);
                          }).catch(() => {});
                        }
                      }}
                      style={{
                        padding: '3px 10px', borderRadius: 6,
                        border: '1px solid #7c3aed', background: aiOpen ? '#7c3aed' : 'transparent',
                        color: aiOpen ? '#fff' : '#7c3aed', cursor: 'pointer', fontSize: 11, fontWeight: 600,
                        display: 'flex', alignItems: 'center', gap: 4,
                      }}
                    >
                      {i.contentGenerateAI}
                    </button>
                  </div>
                </div>

                {/* AI generator panel */}
                {aiOpen && (
                  <div style={{
                    padding: '10px 12px', background: '#f5f3ff',
                    border: '1px solid #ddd6fe', borderBottom: 'none',
                    display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap',
                  }}>
                    {/* Prompt selector — only shown when marketing prompts exist */}
                    {mktPrompts.length > 0 && (
                      <div style={{ flex: '1 1 100%', marginBottom: 2 }}>
                        <div style={{ fontSize: 11, fontWeight: 600, color: '#7c3aed', marginBottom: 4 }}>🎯 Prompt entrenado</div>
                        <select
                          className="form-input"
                          style={{ fontSize: 12 }}
                          value={selectedPromptId}
                          onChange={(e) => setSelectedPromptId(e.target.value)}
                        >
                          {mktPrompts.map((p) => (
                            <option key={p.id} value={p.id}>{p.name}</option>
                          ))}
                          {mktPrompts.length > 1 && (
                            <option value="auto">⚡ Auto (más reciente activo)</option>
                          )}
                        </select>
                      </div>
                    )}
                    <div style={{ flex: '2 1 160px' }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: '#7c3aed', marginBottom: 4 }}>{i.contentAiKeywords}</div>
                      <input
                        className="form-input"
                        style={{ fontSize: 12 }}
                        value={aiKw}
                        onChange={(e) => setAiKw(e.target.value)}
                      />
                    </div>
                    <div style={{ flex: '1 1 100px' }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: '#7c3aed', marginBottom: 4 }}>{i.contentAiTone}</div>
                      <select className="form-input" style={{ fontSize: 12 }} value={aiTone} onChange={(e) => setAiTone(e.target.value)}>
                        <option value="profesional">{i.contentToneProf}</option>
                        <option value="cercano">{i.contentToneFriendly}</option>
                        <option value="informativo">{i.contentToneInfo}</option>
                        <option value="divertido">{i.contentToneFun}</option>
                        <option value="inspirador">{i.contentToneInspire}</option>
                      </select>
                    </div>
                    <button
                      type="button"
                      disabled={aiLoading}
                      onClick={handleGenerate}
                      style={{
                        padding: '7px 16px', borderRadius: 6, border: 'none',
                        background: '#7c3aed', color: '#fff', cursor: 'pointer', fontSize: 12, fontWeight: 700,
                        opacity: aiLoading ? 0.7 : 1, flexShrink: 0,
                      }}
                    >
                      {aiLoading ? i.contentAiGenerating : i.contentAiGenerate}
                    </button>
                  </div>
                )}

                <textarea
                  ref={bodyRef}
                  className="form-input"
                  style={{ borderRadius: '0 0 6px 6px', flex: 1, minHeight: 180, fontFamily: 'monospace', fontSize: 13, resize: 'none' }}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </div>

              {/* Tags */}
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label">{i.contentTagsLabel} <span style={{ fontWeight: 400, color: 'var(--text-muted)' }}>{i.contentTagsSep}</span></label>
                <input
                  className="form-input"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                />
              </div>

              {/* ── Media ──────────────────────────────────────────── */}
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label">{i.contentMediaLabel}</label>

                {/* Tab bar */}
                <div style={{ display: 'flex', borderRadius: '6px 6px 0 0', overflow: 'hidden', border: '1px solid var(--border)', borderBottom: 'none', width: 'fit-content' }}>
                  <button type="button" onClick={() => setMediaTab('upload')}
                    style={{ padding: '5px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer', border: 'none',
                      background: mediaTab === 'upload' ? 'var(--primary)' : 'var(--bg-secondary)',
                      color: mediaTab === 'upload' ? '#fff' : 'var(--text-muted)' }}>
                    {i.contentUploadFile}
                  </button>
                  <button type="button" onClick={() => setMediaTab('url')}
                    style={{ padding: '5px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer', border: 'none',
                      background: mediaTab === 'url' ? 'var(--primary)' : 'var(--bg-secondary)',
                      color: mediaTab === 'url' ? '#fff' : 'var(--text-muted)' }}>
                    {i.contentExternalUrl}
                  </button>
                  <button type="button" onClick={handleOpenAiImageTab}
                    style={{ padding: '5px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer', border: 'none',
                      background: mediaTab === 'ai' ? '#7c3aed' : 'var(--bg-secondary)',
                      color: mediaTab === 'ai' ? '#fff' : '#7c3aed' }}>
                    {i.contentImgTab}
                  </button>
                </div>

                <div style={{ border: '1px solid var(--border)', borderRadius: '0 6px 6px 6px', padding: 12, background: 'var(--bg-secondary)', display: 'flex', flexDirection: 'column', gap: 10 }}>

                  {mediaTab === 'upload' ? (
                    /* File upload */
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <input
                        ref={fileRef}
                        type="file"
                        accept="image/jpeg,image/png,image/gif,image/webp,image/svg+xml,image/avif,video/mp4,video/webm,video/quicktime,video/avi,video/ogg"
                        style={{ display: 'none' }}
                        onChange={handleFileChange}
                      />
                      <button
                        type="button"
                        disabled={uploading}
                        onClick={() => fileRef.current?.click()}
                        style={{
                          padding: '7px 16px', borderRadius: 6, border: '1px dashed var(--border)',
                          background: 'var(--bg)', cursor: uploading ? 'not-allowed' : 'pointer', fontSize: 12, fontWeight: 600,
                          color: 'var(--text-muted)', opacity: uploading ? 0.6 : 1,
                        }}
                      >
                        {uploading ? i.contentUploading : '📎 Subir imagen o video'}
                      </button>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>JPG, PNG, GIF, WebP, MP4, WebM — máx. 200 MB</span>
                      {uploadError && (
                        <span style={{ fontSize: 11, color: '#ef4444', fontWeight: 500 }}>⚠ {uploadError}</span>
                      )}
                    </div>
                  ) : mediaTab === 'url' ? (
                    /* External URL */
                    <input
                      className="form-input"
                      style={{ fontSize: 13 }}
                      value={mediaUrl}
                      onChange={(e) => { setMediaUrl(e.target.value); if (e.target.value) setMediaType('image'); }}
                      placeholder="https://ejemplo.com/imagen.jpg"
                    />
                  ) : (
                    /* AI Image Generator */
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      {/* Usage indicator */}
                      {imgUsage && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          {imgUsage.hasAccess ? (
                            <>
                              <div style={{ flex: 1, height: 6, borderRadius: 3, background: 'var(--border)', overflow: 'hidden' }}>
                                <div style={{
                                  height: '100%', borderRadius: 3,
                                  background: imgUsage.limit === -1 ? '#7c3aed'
                                    : imgUsage.used >= imgUsage.limit ? '#ef4444' : '#7c3aed',
                                  width: imgUsage.limit === -1 ? '20%'
                                    : `${Math.min(100, (imgUsage.used / imgUsage.limit) * 100)}%`,
                                }} />
                              </div>
                              <span style={{ fontSize: 11, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                                {imgUsage.used} / {imgUsage.limit === -1 ? '∞' : imgUsage.limit} {i.contentImgUsage}
                              </span>
                            </>
                          ) : (
                            <span style={{ fontSize: 11, color: '#dc2626', fontWeight: 500 }}>
                              ⚠️ {i.contentImgNoPlan}
                            </span>
                          )}
                        </div>
                      )}

                      {/* Prompt */}
                      <textarea
                        className="form-input"
                        style={{ fontSize: 12, minHeight: 64, resize: 'vertical' }}
                        value={imgPrompt}
                        onChange={(e) => setImgPrompt(e.target.value)}
                        placeholder={i.contentImgPromptPh}
                      />

                      {/* Controls row */}
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
                        {isOwner && (
                          <div>
                            <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 3 }}>{i.contentImgProvider}</div>
                            <select className="form-input" style={{ fontSize: 12, padding: '4px 8px' }}
                              value={imgProvider} onChange={(e) => setImgProvider(e.target.value)}>
                              <option value="">{i.contentImgProviderAuto}</option>
                              {(!imgUsage || imgUsage.availableProviders.includes('openai')) && (
                                <option value="openai">🟢 DALL-E 3 (OpenAI) — $0.04–$0.08</option>
                              )}
                              {(!imgUsage || imgUsage.availableProviders.includes('stability')) && (
                                <option value="stability">🔵 Stable Diffusion XL — ~$0.003</option>
                              )}
                              {(!imgUsage || imgUsage.availableProviders.includes('fal')) && (
                                <option value="fal">⚡ Flux Schnell (Fal.ai) — ~$0.003</option>
                              )}
                            </select>
                          </div>
                        )}
                        <div>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 3 }}>{i.contentImgSize}</div>
                          <select className="form-input" style={{ fontSize: 12, padding: '4px 8px' }}
                            value={imgSize} onChange={(e) => setImgSize(e.target.value)}>
                            <option value="1024x1024">{i.contentImgSquare}</option>
                            <option value="1792x1024">{i.contentImgHoriz}</option>
                            <option value="1024x1792">{i.contentImgVert}</option>
                          </select>
                        </div>
                        <div>
                          <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 3 }}>{i.contentImgStyle}</div>
                          <select className="form-input" style={{ fontSize: 12, padding: '4px 8px' }}
                            value={imgStyle} onChange={(e) => setImgStyle(e.target.value)}>
                            <option value="vivid">{i.contentImgStyleVivid}</option>
                            <option value="natural">{i.contentImgStyleNatural}</option>
                          </select>
                        </div>
                        <button
                          type="button"
                          disabled={imgGenerating || !imgPrompt.trim()}
                          onClick={handleGenerateImage}
                          style={{
                            padding: '6px 18px', borderRadius: 6, border: 'none',
                            background: '#7c3aed', color: '#fff', cursor: imgGenerating ? 'not-allowed' : 'pointer',
                            fontSize: 12, fontWeight: 700, opacity: imgGenerating || !imgPrompt.trim() ? 0.6 : 1,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {imgGenerating ? i.contentImgGenerating : i.contentImgGenerate}
                        </button>
                      </div>

                      {/* Error */}
                      {imgError && (
                        <span style={{ fontSize: 12, color: '#dc2626', fontWeight: 500 }}>⚠️ {imgError}</span>
                      )}

                      {/* Generated preview */}
                      {imgPreview && (
                        <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', padding: 10, background: '#f5f3ff', borderRadius: 8, border: '1px solid #ddd6fe' }}>
                          <img
                            src={imgPreview}
                            alt="Imagen generada"
                            style={{ width: 100, height: 100, objectFit: 'cover', borderRadius: 6, border: '1px solid #ddd6fe', flexShrink: 0 }}
                          />
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            <span style={{ fontSize: 12, fontWeight: 600, color: '#7c3aed' }}>
                              ✨ {i.contentImgGeneratedWith}{imgProviderUsed ? ` — ${
                                imgProviderUsed === 'openai' ? 'DALL-E 3' :
                                imgProviderUsed === 'stability' ? 'Stable Diffusion XL' :
                                imgProviderUsed === 'fal' ? 'Flux Schnell' : imgProviderUsed
                              }` : ''}
                            </span>
                            <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{imgSize} · {imgStyle}</span>
                            <span style={{ fontSize: 11, color: '#16a34a', fontWeight: 600 }}>✓ Adjuntada al post</span>
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button
                                type="button"
                                onClick={applyGeneratedImage}
                                style={{ padding: '4px 12px', borderRadius: 6, border: 'none', background: '#7c3aed', color: '#fff', cursor: 'pointer', fontSize: 11, fontWeight: 700 }}
                              >{i.contentImgUse}</button>
                              <button
                                type="button"
                                onClick={() => { if (mediaUrl === imgPreview) clearMedia(); setImgPreview(''); }}
                                style={{ padding: '4px 10px', borderRadius: 6, border: '1px solid var(--border)', background: 'transparent', color: 'var(--text-muted)', cursor: 'pointer', fontSize: 11 }}
                              >{i.contentImgDiscard}</button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Thumbnail preview */}
                  {mediaUrl && (
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
                      {mediaType === 'video' ? (
                        <video
                          src={mediaUrl}
                          controls
                          style={{ width: 140, height: 80, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--border)', flexShrink: 0, background: '#000' }}
                        />
                      ) : (
                        <img
                          src={mediaUrl}
                          alt={altText || 'preview'}
                          style={{ width: 80, height: 80, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--border)', flexShrink: 0 }}
                          onError={(e) => { (e.target as HTMLImageElement).style.display = 'none'; }}
                        />
                      )}
                      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <input
                          className="form-input"
                          style={{ fontSize: 12 }}
                          value={altText}
                          onChange={(e) => setAltText(e.target.value)}
                          placeholder={i.contentAltText}
                        />
                        <button
                          type="button"
                          onClick={clearMedia}
                          style={{
                            padding: '4px 10px', borderRadius: 6, border: '1px solid #ef4444',
                            background: 'transparent', color: '#ef4444', cursor: 'pointer',
                            fontSize: 11, fontWeight: 600, width: 'fit-content',
                          }}
                        >{i.contentRemoveMedia}</button>
                      </div>
                    </div>
                  )}

                  {/* Video publish mode (Instagram / Facebook) */}
                  {mediaUrl && mediaType === 'video' && (
                    <div style={{ marginTop: 4 }}>
                      <label className="form-label">{lang === 'en' ? 'Publish video as' : 'Publicar video como'}</label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {[
                          { key: 'post', label: lang === 'en' ? 'Post' : 'Post' },
                          { key: 'reel', label: 'Reel' },
                          { key: 'both', label: lang === 'en' ? 'Both' : 'Ambos' },
                        ].map((m) => (
                          <button
                            key={m.key}
                            type="button"
                            onClick={() => setVideoMode(m.key)}
                            style={{
                              flex: 1, padding: '7px 8px', borderRadius: 6, cursor: 'pointer',
                              fontSize: 12, fontWeight: 600,
                              border: `1px solid ${videoMode === m.key ? 'var(--primary)' : 'var(--border)'}`,
                              background: videoMode === m.key ? 'var(--primary)' : 'transparent',
                              color: videoMode === m.key ? '#fff' : 'var(--text-muted)',
                            }}
                          >{m.label}</button>
                        ))}
                      </div>
                      <p style={{ fontSize: 11, color: 'var(--text-muted)', margin: '6px 0 0' }}>
                        {lang === 'en'
                          ? 'On Facebook this controls post vs Reel. Instagram always publishes video as a Reel.'
                          : 'En Facebook controla post vs Reel. En Instagram el video siempre se publica como Reel.'}
                      </p>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* ── RIGHT: Preview ──────────────────────────────────────── */}
            <div className="content-editor-preview" style={{
              width: 320, flexShrink: 0,
              borderLeft: '1px solid var(--border)',
              padding: '20px 20px',
              overflowY: 'auto',
              background: 'var(--bg-secondary)',
              display: 'flex', flexDirection: 'column', gap: 12,
            }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
                {i.contentPreviewLabel} — {CHANNEL_MAP[channel]?.icon} {CHANNEL_MAP[channel]?.label ?? channel}
              </div>
              <PreviewCard channel={channel} title={title} body={body} tagInput={tagInput} mediaUrl={mediaUrl || undefined} altText={altText || undefined} mediaType={mediaType} brandName={brandName} />
              {/* Status preview */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8 }}>
                <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{i.status}:</span>
                {statusBadge(status, STATUS_MAP)}
              </div>
              {(assignedTo || assignedTeam) && (
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {assignedTo && <div>👤 {assignedTo}</div>}
                  {assignedTeam && <div>👥 {assignedTeam}</div>}
                </div>
              )}
            </div>
          </div>

          {/* Footer */}
          <div className="modal-footer" style={{ flexShrink: 0 }}>
            <button type="button" className="btn btn-secondary" onClick={onClose}>{i.cancel}</button>
            <button type="submit" className="btn btn-primary" disabled={saving || uploading}>
              {saving ? i.saving : uploading ? i.contentWaitUpload : isNew ? i.contentCreatePost : i.saveChanges}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Calendar View ─────────────────────────────────────────────────────────────

function CalendarView({ posts, onSelect }: { posts: ContentPost[]; onSelect: (p: ContentPost) => void }) {
  const { lang } = useLangCtx();
  const i = APP[lang];

  const STATUSES = [
    { key: 'draft',          label: i.contentStatusDraft,     color: '#6b7280', bg: '#f3f4f6' },
    { key: 'pending_review', label: i.contentStatusPending,   color: '#d97706', bg: '#fffbeb' },
    { key: 'approved',       label: i.contentStatusApproved,  color: '#2563eb', bg: '#eff6ff' },
    { key: 'published',      label: i.contentStatusPublished, color: '#16a34a', bg: '#f0fdf4' },
  ];

  const CHANNELS = [
    { key: 'blog',      label: 'Blog',      icon: '✍️' },
    { key: 'instagram', label: 'Instagram', icon: '📸' },
    { key: 'facebook',  label: 'Facebook',  icon: '👥' },
    { key: 'linkedin',  label: 'LinkedIn',  icon: '💼' },
    { key: 'twitter',   label: 'Twitter/X', icon: '𝕏'  },
    { key: 'youtube',   label: 'YouTube',   icon: '▶️' },
    { key: 'other',     label: i.contentChannelOther, icon: '🌐' },
  ];

  const STATUS_MAP  = Object.fromEntries(STATUSES.map((s) => [s.key, s]));
  const CHANNEL_MAP = Object.fromEntries(CHANNELS.map((c) => [c.key, c]));

  const today = new Date();
  const [year,  setYear]  = useState(today.getFullYear());
  const [month, setMonth] = useState(today.getMonth());

  const firstDay    = new Date(year, month, 1);
  const startOffset = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const totalCells  = Math.ceil((startOffset + daysInMonth) / 7) * 7;

  const byDay: Record<string, ContentPost[]> = {};
  for (const p of posts) {
    const dt  = p.scheduledAt ?? p.createdAt;
    const key = dt.slice(0, 10);
    (byDay[key] ??= []).push(p);
  }

  // Generate Monday-first day names using Intl
  const dayShortNames = Array.from({ length: 7 }, (_, idx) => {
    const date = new Date(2024, 0, 8 + idx); // Jan 8 2024 = Monday
    return new Intl.DateTimeFormat(i.locale, { weekday: 'short' }).format(date);
  });

  const monthName = new Intl.DateTimeFormat(i.locale, { month: 'long' }).format(new Date(year, month, 1));
  const displayMonth = monthName.charAt(0).toUpperCase() + monthName.slice(1);

  function prevMonth() { if (month === 0) { setYear((y) => y - 1); setMonth(11); } else setMonth((m) => m - 1); }
  function nextMonth() { if (month === 11) { setYear((y) => y + 1); setMonth(0);  } else setMonth((m) => m + 1); }

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16 }}>
        <button className="btn btn-secondary" style={{ padding: '4px 10px' }} onClick={prevMonth}>‹</button>
        <span style={{ fontWeight: 700, fontSize: 15, minWidth: 160, textAlign: 'center' }}>
          {displayMonth} {year}
        </span>
        <button className="btn btn-secondary" style={{ padding: '4px 10px' }} onClick={nextMonth}>›</button>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 1, marginBottom: 1 }}>
        {dayShortNames.map((d) => (
          <div key={d} style={{ textAlign: 'center', fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', padding: '4px 0' }}>
            {d}
          </div>
        ))}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', gap: 1 }}>
        {Array.from({ length: totalCells }).map((_, idx) => {
          const dayNum = idx - startOffset + 1;
          if (dayNum < 1 || dayNum > daysInMonth) {
            return <div key={idx} style={{ minHeight: 80, background: 'var(--bg-secondary)', borderRadius: 4, opacity: 0.4 }} />;
          }
          const dateKey  = `${year}-${String(month + 1).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
          const dayPosts = byDay[dateKey] ?? [];
          const isToday  = year === today.getFullYear() && month === today.getMonth() && dayNum === today.getDate();
          return (
            <div key={idx} style={{
              minHeight: 80, padding: '4px 5px',
              background: 'var(--card-bg)', borderRadius: 4,
              border: isToday ? '2px solid var(--primary)' : '1px solid var(--border)',
            }}>
              <div style={{
                fontSize: 11, fontWeight: isToday ? 700 : 400,
                color: isToday ? 'var(--primary)' : 'var(--text-muted)', marginBottom: 3,
              }}>{dayNum}</div>
              {dayPosts.slice(0, 3).map((p) => {
                const ch = CHANNEL_MAP[p.channel] ?? CHANNEL_MAP['other'];
                const st = STATUS_MAP[p.status]   ?? STATUS_MAP['draft'];
                return (
                  <div
                    key={p.id}
                    onClick={() => onSelect(p)}
                    style={{
                      fontSize: 10, padding: '2px 4px', borderRadius: 3, marginBottom: 2,
                      background: st.bg, color: st.color, cursor: 'pointer',
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                      border: `1px solid ${st.color}33`,
                    }}
                    title={p.title}
                  >
                    {ch.icon} {p.title}
                  </div>
                );
              })}
              {dayPosts.length > 3 && (
                <div style={{ fontSize: 9, color: 'var(--text-muted)' }}>+{dayPosts.length - 3}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Campaign generator (agent) ──────────────────────────────────────────────────

function CampaignModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const { lang } = useLangCtx();
  const en = lang === 'en';
  const [theme, setTheme]       = useState('');
  const [count, setCount]       = useState(5);
  const [channel, setChannel]   = useState('instagram');
  const [cross, setCross]       = useState<string[]>([]);
  const [tone, setTone]         = useState('profesional');
  const [startDate, setStartDate] = useState('');
  const [spacing, setSpacing]   = useState(2);
  const [withImages, setWithImages] = useState(false);
  const [busy, setBusy]         = useState(false);
  const [error, setError]       = useState('');

  async function run() {
    if (!theme.trim()) { setError(en ? 'Enter a theme' : 'Escribe el tema'); return; }
    setBusy(true); setError('');
    try {
      await generateContentCampaign({
        theme: theme.trim(), count, channel, tone,
        crosspostChannels: cross.filter((c) => c !== channel).join(','),
        startDate: startDate || undefined,
        spacingDays: spacing,
        withImages,
      });
      onDone();
    } catch (e: unknown) { setError(e instanceof Error ? e.message : 'Error'); }
    finally { setBusy(false); }
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" style={{ maxWidth: 520 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <h2 className="modal-title">✨ {en ? 'Generate post series' : 'Generar serie de posts'}</h2>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>
        <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 12 }}>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: 0 }}>
            {en ? 'The assistant creates several draft posts from a theme. You review and approve each one to publish.'
                : 'El asistente crea varios borradores a partir de un tema. Tú los revisas y apruebas para publicar.'}
          </p>
          <div className="form-group" style={{ margin: 0 }}>
            <label className="form-label">{en ? 'Theme / objective' : 'Tema / objetivo'}</label>
            <input className="form-input" value={theme} onChange={(e) => setTheme(e.target.value)} placeholder={en ? 'e.g. December shipping promo to DR' : 'ej. promoción de envíos a RD en diciembre'} autoFocus />
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <div className="form-group" style={{ margin: 0, flex: '1 1 90px' }}>
              <label className="form-label">{en ? 'Posts' : 'Nº de posts'}</label>
              <input className="form-input" type="number" min={1} max={12} value={count} onChange={(e) => setCount(Math.min(12, Math.max(1, +e.target.value || 1)))} />
            </div>
            <div className="form-group" style={{ margin: 0, flex: '1 1 130px' }}>
              <label className="form-label">{en ? 'Channel' : 'Canal'}</label>
              <select className="form-input" value={channel} onChange={(e) => setChannel(e.target.value)}>
                <option value="instagram">📸 Instagram</option>
                <option value="facebook">👥 Facebook</option>
                <option value="linkedin">💼 LinkedIn</option>
                <option value="twitter">𝕏 Twitter/X</option>
                <option value="blog">✍️ Blog</option>
              </select>
            </div>
            <div className="form-group" style={{ margin: 0, flex: '1 1 120px' }}>
              <label className="form-label">{en ? 'Tone' : 'Tono'}</label>
              <select className="form-input" value={tone} onChange={(e) => setTone(e.target.value)}>
                <option value="profesional">{en ? 'Professional' : 'Profesional'}</option>
                <option value="cercano">{en ? 'Friendly' : 'Cercano'}</option>
                <option value="informativo">{en ? 'Informative' : 'Informativo'}</option>
                <option value="divertido">{en ? 'Fun' : 'Divertido'}</option>
                <option value="inspirador">{en ? 'Inspiring' : 'Inspirador'}</option>
              </select>
            </div>
          </div>
          <div>
            <label className="form-label">{en ? 'Also publish to' : 'Publicar también en'}</label>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              {['instagram', 'facebook', 'twitter', 'linkedin'].filter((c) => c !== channel).map((c) => (
                <label key={c} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, cursor: 'pointer' }}>
                  <input type="checkbox" checked={cross.includes(c)} onChange={(e) => setCross((p) => e.target.checked ? [...new Set([...p, c])] : p.filter((x) => x !== c))} />
                  {c}
                </label>
              ))}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <div className="form-group" style={{ margin: 0, flex: '1 1 150px' }}>
              <label className="form-label">{en ? 'Start date' : 'Fecha de inicio'}</label>
              <input className="form-input" type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </div>
            <div className="form-group" style={{ margin: 0, flex: '1 1 120px' }}>
              <label className="form-label">{en ? 'Days apart' : 'Días entre posts'}</label>
              <input className="form-input" type="number" min={0} max={30} value={spacing} onChange={(e) => setSpacing(Math.max(0, +e.target.value || 0))} />
            </div>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
            <input type="checkbox" checked={withImages} onChange={(e) => setWithImages(e.target.checked)} />
            {en ? 'Also generate an AI image per post (has a cost)' : 'Generar también una imagen con IA por post (tiene costo)'}
          </label>
          {error && <div style={{ color: 'var(--danger)', fontSize: 13 }}>{error}</div>}
        </div>
        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: '12px 20px' }}>
          <button className="btn btn-secondary" onClick={onClose} disabled={busy}>{en ? 'Cancel' : 'Cancelar'}</button>
          <button className="btn btn-primary" onClick={run} disabled={busy}>
            {busy ? (en ? 'Generating…' : 'Generando…') : (en ? 'Generate drafts' : 'Generar borradores')}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────

// ── Brand voice editor ──────────────────────────────────────────────────────
function BrandVoiceModal({ lang, onClose }: { lang: string; onClose: () => void }) {
  const en = lang === 'en';
  const [p, setP] = useState<BrandProfile>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getBrandProfile().then((d) => { if (d) setP(d); }).catch(() => {}).finally(() => setLoading(false));
  }, []);

  const set = (k: keyof BrandProfile, v: string) => { setP((x) => ({ ...x, [k]: v })); setSaved(false); };
  async function save() {
    setSaving(true);
    try { await saveBrandProfile(p); setSaved(true); } catch { alert('Error'); }
    finally { setSaving(false); }
  }

  const field = (label: string, k: keyof BrandProfile, placeholder: string, textarea = false) => (
    <div style={{ marginBottom: 12 }}>
      <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{label}</label>
      {textarea
        ? <textarea className="form-input" rows={2} value={(p[k] as string) || ''} placeholder={placeholder} onChange={(e) => set(k, e.target.value)} style={{ width: '100%', resize: 'vertical' }} />
        : <input className="form-input" value={(p[k] as string) || ''} placeholder={placeholder} onChange={(e) => set(k, e.target.value)} style={{ width: '100%' }} />}
    </div>
  );

  return (
    <div className="modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="modal" style={{ maxWidth: 560, maxHeight: '86vh', display: 'flex', flexDirection: 'column' }}>
        <div className="modal-header">
          <h2 className="modal-title">🎨 {en ? 'Brand voice' : 'Voz de marca'}</h2>
          <button className="modal-close" onClick={onClose}>×</button>
        </div>
        <div style={{ flex: 1, overflowY: 'auto', padding: '16px 20px' }}>
          <p style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 14 }}>
            {en ? 'This feeds EVERY AI content generation so posts sound like your business, not generic.'
                : 'Esto alimenta TODA la generación de contenido con IA para que el contenido suene a tu negocio, no genérico.'}
          </p>
          {loading ? <div style={{ textAlign: 'center', padding: 20, color: 'var(--text-muted)' }}>…</div> : (
            <>
              {field(en ? 'Business name' : 'Nombre del negocio', 'business_name', 'ej. TS Couriers')}
              {field(en ? 'What you do / sell' : 'Qué haces / vendes', 'description', en ? 'e.g. Door-to-door shipping UK→DR' : 'ej. Envíos puerta a puerta UK→Rep. Dominicana', true)}
              {field(en ? 'Target audience' : 'Público objetivo', 'audience', en ? 'e.g. Dominicans in the UK sending parcels home' : 'ej. Dominicanos en UK que envían paquetes a casa')}
              {field(en ? 'Voice / tone' : 'Voz / tono', 'tone', en ? 'e.g. warm, trustworthy, close' : 'ej. cercano, confiable, cálido')}
              {field(en ? 'Topics / keywords to highlight' : 'Temas / palabras a destacar', 'keywords', en ? 'e.g. fast delivery, tracking, fair prices' : 'ej. entrega rápida, rastreo, precios justos', true)}
              {field(en ? 'Avoid (words/claims)' : 'Evitar (palabras/promesas)', 'avoid', en ? 'e.g. no exaggerated claims' : 'ej. nada de promesas exageradas ni jerga', true)}
              {field(en ? 'Default call to action' : 'Llamada a la acción típica', 'cta_default', en ? 'e.g. Message us on WhatsApp' : 'ej. Escríbenos al WhatsApp')}
              <div style={{ display: 'flex', gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{en ? 'Language' : 'Idioma'}</label>
                  <input className="form-input" value={p.language || ''} placeholder="es / en" onChange={(e) => set('language', e.target.value)} style={{ width: '100%' }} />
                </div>
                <div style={{ flex: 1 }}>
                  <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 4 }}>Emojis</label>
                  <select className="form-input" value={p.emoji_level || 'medium'} onChange={(e) => set('emoji_level', e.target.value)} style={{ width: '100%' }}>
                    <option value="none">{en ? 'None' : 'Ninguno'}</option>
                    <option value="low">{en ? 'Few' : 'Pocos'}</option>
                    <option value="medium">{en ? 'Moderate' : 'Moderado'}</option>
                    <option value="high">{en ? 'Many' : 'Muchos'}</option>
                  </select>
                </div>
              </div>
            </>
          )}
        </div>
        <div className="modal-footer" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, alignItems: 'center' }}>
          {saved && <span style={{ fontSize: 12, color: '#16a34a' }}>✓ {en ? 'Saved' : 'Guardado'}</span>}
          <button className="btn btn-secondary" onClick={onClose}>{en ? 'Close' : 'Cerrar'}</button>
          <button className="btn btn-primary" disabled={saving || loading} onClick={save}>{saving ? '…' : (en ? 'Save' : 'Guardar')}</button>
        </div>
      </div>
    </div>
  );
}

export default function ContentPage() {
  const { lang } = useLangCtx();
  const i = APP[lang];

  const STATUSES = [
    { key: 'draft',          label: i.contentStatusDraft,     color: '#6b7280', bg: '#f3f4f6' },
    { key: 'pending_review', label: i.contentStatusPending,   color: '#d97706', bg: '#fffbeb' },
    { key: 'approved',       label: i.contentStatusApproved,  color: '#2563eb', bg: '#eff6ff' },
    { key: 'published',      label: i.contentStatusPublished, color: '#16a34a', bg: '#f0fdf4' },
  ];

  const CHANNELS = [
    { key: 'blog',      label: 'Blog',      icon: '✍️' },
    { key: 'instagram', label: 'Instagram', icon: '📸' },
    { key: 'facebook',  label: 'Facebook',  icon: '👥' },
    { key: 'linkedin',  label: 'LinkedIn',  icon: '💼' },
    { key: 'twitter',   label: 'Twitter/X', icon: '𝕏'  },
    { key: 'youtube',   label: 'YouTube',   icon: '▶️' },
    { key: 'other',     label: i.contentChannelOther, icon: '🌐' },
  ];

  const STATUS_MAP  = Object.fromEntries(STATUSES.map((s) => [s.key, s]));
  const CHANNEL_MAP = Object.fromEntries(CHANNELS.map((c) => [c.key, c]));

  const [posts,   setPosts]   = useState<ContentPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [view,    setView]    = useState<'list' | 'calendar'>('list');

  const [filterStatus,  setFilterStatus]  = useState('');
  const [filterChannel, setFilterChannel] = useState('');
  const [search,        setSearch]        = useState('');

  const [editing,   setEditing]   = useState<Partial<ContentPost> | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [campaignOpen, setCampaignOpen] = useState(false);
  const [brandOpen, setBrandOpen] = useState(false);
  const [deleting,  setDeleting]  = useState<string | null>(null);
  const [duping,    setDuping]    = useState<string | null>(null);
  const [actioning, setActioning] = useState<string | null>(null);
  const [viewError, setViewError] = useState<ContentPost | null>(null);
  const [rescheduleFor, setRescheduleFor] = useState<ContentPost | null>(null);
  const [rescheduleAt,  setRescheduleAt]  = useState('');
  const [rescheduleBusy, setRescheduleBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await getContentPosts({
        status:  filterStatus  || undefined,
        channel: filterChannel || undefined,
      });
      setPosts(data);
    } catch { /* silent */ }
    finally { setLoading(false); }
  }, [filterStatus, filterChannel]);

  useEffect(() => { load(); }, [load]);

  const filtered = posts.filter((p) =>
    !search ||
    p.title.toLowerCase().includes(search.toLowerCase()) ||
    (p.tags ?? []).some((t) => t.toLowerCase().includes(search.toLowerCase())) ||
    (p.assignedTo ?? '').toLowerCase().includes(search.toLowerCase())
  );

  async function handleSave(data: Partial<ContentPost>) {
    if (editing?.id) {
      const updated = await updateContentPost(editing.id, data);
      setPosts((prev) => prev.map((p) => p.id === updated.id ? updated : p));
    } else {
      const created = await createContentPost(data);
      setPosts((prev) => [created, ...prev]);
    }
  }

  async function handleDelete(id: string) {
    await deleteContentPost(id);
    setPosts((prev) => prev.filter((p) => p.id !== id));
    setDeleting(null);
  }

  async function handleQuickStatus(id: string, status: ContentPost['status']) {
    setActioning(id);
    try {
      const updated = await updateContentPost(id, { status });
      setPosts((prev) => prev.map((p) => p.id === updated.id ? updated : p));
    } catch { /* silent */ }
    finally { setActioning(null); }
  }

  // Publish NOW / Retry: re-enqueue the publish job immediately (approved + no future
  // schedule). This actually (re)publishes to the connected network instead of just
  // flipping the status flag. The job finishes async, so we reload shortly after.
  async function handlePublishNow(id: string) {
    setActioning(id);
    try {
      const updated = await updateContentPost(id, { status: 'approved', scheduledAt: null as any });
      setPosts((prev) => prev.map((p) => p.id === updated.id ? updated : p));
      setTimeout(() => { load(); }, 2500);
    } catch (e: any) {
      alert(e?.message || 'No se pudo publicar.');
    } finally { setActioning(null); }
  }

  // Quick reschedule from the list without opening the full editor.
  async function handleReschedule() {
    if (!rescheduleFor) return;
    setRescheduleBusy(true);
    try {
      const iso = rescheduleAt ? new Date(rescheduleAt).toISOString() : null;
      const updated = await updateContentPost(rescheduleFor.id, { scheduledAt: iso as any });
      setPosts((prev) => prev.map((p) => p.id === updated.id ? updated : p));
      setRescheduleFor(null); setRescheduleAt('');
    } catch (e: any) {
      alert(e?.message || 'No se pudo reprogramar.');
    } finally { setRescheduleBusy(false); }
  }

  function openReschedule(p: ContentPost) {
    setRescheduleFor(p);
    // Prefill from current scheduledAt in local datetime-local format
    if (p.scheduledAt) {
      const d = new Date(p.scheduledAt);
      const pad = (n: number) => String(n).padStart(2, '0');
      setRescheduleAt(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`);
    } else {
      setRescheduleAt('');
    }
  }

  async function handleDuplicate(p: ContentPost) {
    setDuping(p.id);
    try {
      const { id: _id, createdAt: _c, updatedAt: _u, publishedAt: _pub, authorId: _ai, authorName: _an, ...rest } = p;
      const created = await createContentPost({ ...rest, title: `${i.contentCopyOf} ${p.title}`, status: 'draft', publishedAt: undefined });
      setPosts((prev) => [created, ...prev]);
    } catch { /* silent */ }
    finally { setDuping(null); }
  }

  function openNew()               { setEditing({});  setModalOpen(true); }
  function openEdit(p: ContentPost){ setEditing(p);   setModalOpen(true); }

  const counts = Object.fromEntries(STATUSES.map((s) => [s.key, posts.filter((p) => p.status === s.key).length]));

  return (
    <div style={{ padding: '24px 28px', maxWidth: 1200, margin: '0 auto' }}>

      {/* Page header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 24, flexWrap: 'wrap', gap: 12 }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0 }}>{i.contentTitle}</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>{i.contentSubtitle}</p>
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <a className="btn btn-secondary" href="/ai-prompts?category=marketing" style={{ textDecoration: 'none' }}>🤖 {lang === 'en' ? 'Auto agents' : 'Agentes automáticos'}</a>
          <button className="btn btn-secondary" onClick={() => setBrandOpen(true)}>🎨 {lang === 'en' ? 'Brand voice' : 'Voz de marca'}</button>
          <button className="btn btn-secondary" onClick={() => setCampaignOpen(true)}>✨ {lang === 'en' ? 'Generate post series' : 'Generar serie de posts'}</button>
          <button className="btn btn-primary" onClick={openNew}>{i.contentNewPost}</button>
        </div>
      </div>

      {campaignOpen && <CampaignModal onClose={() => setCampaignOpen(false)} onDone={() => { setCampaignOpen(false); load(); }} />}
      {brandOpen && <BrandVoiceModal lang={lang} onClose={() => setBrandOpen(false)} />}

      {/* Stats row */}
      <div style={{ display: 'flex', gap: 12, marginBottom: 20, flexWrap: 'wrap' }}>
        {STATUSES.map((s) => (
          <div
            key={s.key}
            onClick={() => setFilterStatus(filterStatus === s.key ? '' : s.key)}
            style={{
              flex: '1 1 100px', padding: '12px 16px', borderRadius: 10, cursor: 'pointer',
              background: filterStatus === s.key ? s.bg : 'var(--card-bg)',
              border: filterStatus === s.key ? `2px solid ${s.color}` : '1px solid var(--border)',
              transition: 'all 0.1s',
            }}
          >
            <div style={{ fontSize: 22, fontWeight: 700, color: s.color }}>
              {counts[s.key] ?? 0}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{s.label}</div>
          </div>
        ))}
        <div style={{ flex: '1 1 100px', padding: '12px 16px', borderRadius: 10, background: 'var(--card-bg)', border: '1px solid var(--border)' }}>
          <div style={{ fontSize: 22, fontWeight: 700 }}>{posts.length}</div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>{i.total}</div>
        </div>
      </div>

      {/* Toolbar */}
      <div style={{ display: 'flex', gap: 10, marginBottom: 16, flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          className="form-input"
          style={{ flex: '1 1 200px', fontSize: 13 }}
          placeholder={i.contentSearchHint}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <select className="form-input" style={{ fontSize: 13 }} value={filterStatus} onChange={(e) => setFilterStatus(e.target.value)}>
          <option value="">{i.contentAllStatuses}</option>
          {STATUSES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        <select className="form-input" style={{ fontSize: 13 }} value={filterChannel} onChange={(e) => setFilterChannel(e.target.value)}>
          <option value="">{i.contentAllChannels}</option>
          {CHANNELS.map((c) => <option key={c.key} value={c.key}>{c.icon} {c.label}</option>)}
        </select>
        <div style={{ display: 'flex', borderRadius: 6, overflow: 'hidden', border: '1px solid var(--border)', flexShrink: 0 }}>
          {(['list', 'calendar'] as const).map((v) => (
            <button
              key={v}
              onClick={() => setView(v)}
              style={{
                padding: '6px 14px', fontSize: 12, fontWeight: 600, cursor: 'pointer', border: 'none',
                background: view === v ? 'var(--primary)' : 'var(--bg)',
                color: view === v ? '#fff' : 'var(--text-muted)',
              }}
            >
              {v === 'list' ? i.contentListView : i.contentCalView}
            </button>
          ))}
        </div>
      </div>

      {/* Content */}
      {loading ? (
        <div style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>{i.loading}</div>
      ) : view === 'calendar' ? (
        <CalendarView posts={filtered} onSelect={openEdit} />
      ) : filtered.length === 0 ? (
        <div style={{ textAlign: 'center', padding: 60, color: 'var(--text-muted)' }}>
          <div style={{ fontSize: 36, marginBottom: 12 }}>📭</div>
          <div style={{ fontSize: 15, fontWeight: 500 }}>
            {search || filterStatus || filterChannel ? i.contentNoResults : i.contentNoPostsYet}
          </div>
          {!search && !filterStatus && !filterChannel && (
            <button className="btn btn-primary" style={{ marginTop: 16 }} onClick={openNew}>
              {i.contentCreateFirst}
            </button>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 0 }}>
          {/* Table header */}
          <div style={{
            display: 'grid', gridTemplateColumns: '1fr 110px 140px 100px 110px 100px 100px',
            padding: '8px 14px', fontSize: 11, fontWeight: 700, color: 'var(--text-muted)',
            textTransform: 'uppercase', letterSpacing: '0.04em',
            borderBottom: '2px solid var(--border)', background: 'var(--bg-secondary)',
            borderRadius: '8px 8px 0 0',
          }}>
            <span>{i.titleLabel}</span>
            <span>{i.channelLabel}</span>
            <span>{i.status}</span>
            <span>{i.contentColAssigned}</span>
            <span>{i.contentColScheduled}</span>
            <span>{i.contentColPublished}</span>
            <span style={{ textAlign: 'right' }}>{i.actions}</span>
          </div>

          {filtered.map((p) => (
            <div
              key={p.id}
              style={{
                display: 'grid', gridTemplateColumns: '1fr 110px 140px 100px 110px 100px 100px',
                padding: '12px 14px', alignItems: 'center',
                borderBottom: '1px solid var(--border)',
                background: 'var(--card-bg)',
                transition: 'background 0.1s',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-secondary)')}
              onMouseLeave={(e) => (e.currentTarget.style.background = 'var(--card-bg)')}
            >
              {/* Title + tags */}
              <div style={{ minWidth: 0 }}>
                <div
                  style={{ fontWeight: 600, fontSize: 14, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer', color: 'var(--primary)' }}
                  onClick={() => openEdit(p)}
                >
                  {p.title}
                </div>
                {p.tags && p.tags.length > 0 && (
                  <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
                    {p.tags.map((t) => (
                      <span key={t} style={{
                        fontSize: 10, padding: '1px 6px', borderRadius: 99,
                        background: 'var(--bg-secondary)', color: 'var(--text-muted)', border: '1px solid var(--border)',
                      }}>{t}</span>
                    ))}
                  </div>
                )}
              </div>

              <div>{channelBadge(p.channel, CHANNEL_MAP)}</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                {statusBadge(p.status, STATUS_MAP)}
                {p.errorMessage && (
                  <button type="button" title="Ver detalle del error" onClick={() => setViewError(p)} style={{
                    fontSize: 10, padding: '2px 6px', borderRadius: 4,
                    background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca',
                    cursor: 'pointer', maxWidth: 140, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    display: 'block', textAlign: 'left',
                  }}>⚠️ Error — ver</button>
                )}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {p.assignedTo ?? '—'}
              </div>
              {/* Scheduled column */}
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                {p.scheduledAt ? (
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    {p.status === 'approved' && new Date(p.scheduledAt) > new Date() && (
                      <span style={{ color: '#d97706' }}>⏰</span>
                    )}
                    {fmtDate(p.scheduledAt, i.locale)}
                  </span>
                ) : '—'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{fmtDate(p.publishedAt, i.locale)}</div>

              {/* Actions */}
              <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
                <button
                  className="btn btn-secondary"
                  style={{ fontSize: 11, padding: '3px 8px' }}
                  onClick={() => openEdit(p)}
                  title={i.edit}
                >✏️</button>
                <button
                  className="btn btn-secondary"
                  style={{ fontSize: 11, padding: '3px 8px', opacity: duping === p.id ? 0.5 : 1 }}
                  onClick={() => handleDuplicate(p)}
                  disabled={duping === p.id}
                  title="Duplicar"
                >⎘</button>

                {/* Reschedule — for not-yet-published posts */}
                {p.status !== 'published' && (
                  <button
                    className="btn btn-secondary"
                    style={{ fontSize: 11, padding: '3px 8px' }}
                    onClick={() => openReschedule(p)}
                    title="Reprogramar fecha/hora"
                  >🕐</button>
                )}

                {/* Approve — for draft / pending_review */}
                {(p.status === 'draft' || p.status === 'pending_review') && (
                  <button
                    className="btn btn-secondary"
                    style={{ fontSize: 11, padding: '3px 8px', color: '#2563eb', opacity: actioning === p.id ? 0.5 : 1 }}
                    disabled={actioning === p.id}
                    onClick={() => handleQuickStatus(p.id, 'approved')}
                    title={i.contentApprove}
                  >{i.contentApprove}</button>
                )}

                {/* Publish now / Retry — for approved posts */}
                {p.status === 'approved' && (
                  <button
                    className="btn btn-secondary"
                    style={{ fontSize: 11, padding: '3px 8px', color: p.errorMessage ? '#d97706' : '#16a34a', opacity: actioning === p.id ? 0.5 : 1, fontWeight: 600 }}
                    disabled={actioning === p.id}
                    onClick={() => handlePublishNow(p.id)}
                    title={p.errorMessage ? 'Reintentar publicación' : 'Publicar ahora'}
                  >{actioning === p.id ? '…' : p.errorMessage ? '↻ Reintentar' : '🚀'}</button>
                )}

                <button
                  className="btn btn-secondary"
                  style={{ fontSize: 11, padding: '3px 8px', color: '#ef4444' }}
                  title={i.delete}
                  onClick={() => setDeleting(p.id)}
                >🗑</button>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Post modal */}
      {modalOpen && (
        <PostModal
          post={editing}
          onClose={() => { setModalOpen(false); setEditing(null); }}
          onSave={handleSave}
        />
      )}

      {/* Delete confirm */}
      {deleting && (
        <div className="modal-overlay" onClick={() => setDeleting(null)}>
          <div className="modal" style={{ maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="modal-title">{i.contentDeleteTitle}</h2>
              <button className="modal-close" onClick={() => setDeleting(null)}>×</button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: 14, margin: 0 }}>{i.contentDeleteConfirm}</p>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setDeleting(null)}>{i.cancel}</button>
              <button
                className="btn btn-primary"
                style={{ background: '#ef4444', borderColor: '#ef4444' }}
                onClick={() => handleDelete(deleting)}
              >{i.delete}</button>
            </div>
          </div>
        </div>
      )}

      {/* Publish error detail */}
      {viewError && (
        <div className="modal-overlay" onClick={() => setViewError(null)}>
          <div className="modal" style={{ maxWidth: 480 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="modal-title">⚠️ Error al publicar</h2>
              <button className="modal-close" onClick={() => setViewError(null)}>×</button>
            </div>
            <div className="modal-body">
              <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 8 }}>{viewError.title}</div>
              <div style={{ fontSize: 13, padding: 12, background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca', borderRadius: 8, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                {viewError.errorMessage}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 10 }}>
                Corrige la causa (conexión de la red, permisos, contenido) y pulsa <strong>↻ Reintentar</strong>.
              </div>
            </div>
            <div className="modal-footer">
              <button className="btn btn-secondary" onClick={() => setViewError(null)}>{i.close}</button>
              <button className="btn btn-primary" disabled={actioning === viewError.id}
                onClick={() => { const id = viewError.id; setViewError(null); handlePublishNow(id); }}>
                ↻ Reintentar
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Quick reschedule */}
      {rescheduleFor && (
        <div className="modal-overlay" onClick={() => setRescheduleFor(null)}>
          <div className="modal" style={{ maxWidth: 420 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2 className="modal-title">🕐 Reprogramar</h2>
              <button className="modal-close" onClick={() => setRescheduleFor(null)}>×</button>
            </div>
            <div className="modal-body">
              <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 10 }}>{rescheduleFor.title}</div>
              <label className="form-label">Fecha y hora de publicación</label>
              <input type="datetime-local" className="form-input" value={rescheduleAt}
                onChange={(e) => setRescheduleAt(e.target.value)} />
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 8 }}>
                Déjalo vacío para quitar la programación. Si el post está <strong>aprobado</strong>, se reprograma el envío automático.
              </div>
            </div>
            <div className="modal-footer">
              {rescheduleAt && (
                <button className="btn btn-ghost" style={{ marginRight: 'auto', color: 'var(--danger)' }}
                  onClick={() => setRescheduleAt('')}>Quitar fecha</button>
              )}
              <button className="btn btn-secondary" onClick={() => setRescheduleFor(null)}>{i.cancel}</button>
              <button className="btn btn-primary" disabled={rescheduleBusy} onClick={handleReschedule}>
                {rescheduleBusy ? '…' : i.save}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
