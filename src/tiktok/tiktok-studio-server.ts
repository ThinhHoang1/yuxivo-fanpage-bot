import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import type { BotConfig } from '../config/env.js';
import {
  TikTokClient,
  type TikTokPostMode,
  type TikTokPrivacyLevel,
} from './tiktok-client.js';

const ALLOWED_ORIGINS = new Set([
  'https://thinhhoang1.github.io',
  'http://127.0.0.1:4322',
  'http://localhost:4322',
]);

function setCorsAndSecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin || '';
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function renderLocalHubHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Yuxivo TikTok Creator Studio — Direct Post & Multi-Channel Hub</title>
  <style>
    :root { --bg:#FBF8F1; --card:#FFF; --ink:#1C1917; --muted:#57534E; --brand:#059669; --dark:#064E3B; --border:#E7E5E4; --warn:#B45309; --err:#B91C1C; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; background:var(--bg); color:var(--ink); padding:26px 18px 64px; }
    .wrap { max-width:980px; margin:0 auto; display:flex; flex-direction:column; gap:18px; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:20px; padding:24px 26px; box-shadow:0 8px 24px rgba(0,0,0,.04); }
    h1 { margin:0 0 6px; font-size:25px; color:var(--dark); }
    h2 { margin:0 0 10px; font-size:18px; color:var(--dark); }
    p.sub { margin:0; color:var(--muted); font-size:14px; line-height:1.5; }
    .row { display:flex; align-items:center; justify-content:space-between; gap:14px; flex-wrap:wrap; }
    .btn { display:inline-flex; align-items:center; justify-content:center; gap:8px; border:0; border-radius:12px; padding:12px 20px; font-weight:700; font-size:14.5px; cursor:pointer; text-decoration:none; transition:opacity .15s, transform .1s; }
    .btn:disabled { opacity:.45; cursor:not-allowed; }
    .btn-tt { background:#111827; color:#FFF; }
    .btn-tt:hover:not(:disabled) { background:#1F2937; }
    .btn-brand { background:var(--brand); color:#FFF; }
    .btn-brand:hover:not(:disabled) { background:#047857; }
    .btn-outline { background:#FFF; color:#1C1917; border:1.5px solid #D6D3D1; }
    .btn-outline:hover:not(:disabled) { background:#F5F5F4; }
    .btn-sm { padding:7px 12px; border-radius:9px; font-size:12.5px; font-weight:700; border:1px solid var(--border); background:#FFF; cursor:pointer; }
    .btn-sm.on { background:#ECFDF5; color:#065F46; border-color:#A7F3D0; }
    .btn-sm.off { background:#FEF3C7; color:#92400E; border-color:#FDE68A; }
    .btn-sm.del { color:#B91C1C; border-color:#FECACA; }
    .channels { display:flex; flex-direction:column; gap:10px; margin-top:14px; }
    .ch { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding:14px 16px; border:1px solid var(--border); border-radius:14px; background:#FAFAF9; }
    .ch.paused { opacity:.78; }
    .ch-left { display:flex; align-items:center; gap:12px; }
    .avatar { width:42px; height:42px; border-radius:50%; object-fit:cover; background:#E5E7EB; flex-shrink:0; }
    .mono { font-family:ui-monospace,Consolas,monospace; font-size:12px; color:#374151; background:#F3F4F6; padding:3px 7px; border-radius:6px; }
    .note { padding:12px 14px; border-radius:12px; font-size:13.5px; margin-top:12px; display:none; line-height:1.5; }
    .note.ok { display:block; background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; }
    .note.err { display:block; background:#FEF2F2; color:#991B1B; border:1px solid #FECACA; }
    .note.info { display:block; background:#EFF6FF; color:#1E40AF; border:1px solid #BFDBFE; }
    .note.warn { display:block; background:#FFFBEB; color:#92400E; border:1px solid #FDE68A; }
    input[type="text"], select, textarea { width:100%; padding:10px 12px; border-radius:10px; border:1.5px solid #D6D3D1; font-size:14px; font-family:inherit; background:#FFF; color:var(--ink); }
    textarea { resize:vertical; min-height:92px; }
    label.field-label { display:block; font-size:13.5px; font-weight:800; color:#1C1917; margin-bottom:6px; }
    .grid-2 { display:grid; grid-template-columns:280px 1fr; gap:24px; align-items:start; margin-top:16px; }
    @media (max-width: 780px) { .grid-2 { grid-template-columns:1fr; } }
    .preview-shell { background:#0F172A; border-radius:18px; aspect-ratio:9/16; width:100%; max-width:280px; margin:0 auto; overflow:hidden; display:flex; align-items:center; justify-content:center; border:2px solid #1E293B; position:relative; }
    .preview-shell video { width:100%; height:100%; object-fit:contain; display:none; background:#000; }
    .preview-empty { color:#94A3B8; font-size:13px; text-align:center; padding:18px; }
    .creator-banner { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; background:#F0FDF4; border:1.5px solid #BBF7D0; border-radius:14px; padding:12px 16px; margin-bottom:16px; }
    .creator-meta { font-size:12.5px; color:#047857; margin-top:2px; }
    .form-col { display:flex; flex-direction:column; gap:15px; }
    .check-row { display:flex; flex-wrap:wrap; gap:16px; margin-top:4px; }
    .check-item { display:inline-flex; align-items:center; gap:8px; font-size:14px; font-weight:600; cursor:pointer; }
    .check-item.disabled { opacity:.5; cursor:not-allowed; }
    .switch-box { border:1.5px solid var(--border); border-radius:14px; padding:14px 16px; background:#FAFAF9; }
    .switch-head { display:flex; align-items:center; justify-content:space-between; gap:12px; }
    .switch { position:relative; display:inline-block; width:46px; height:26px; flex-shrink:0; }
    .switch input { opacity:0; width:0; height:0; }
    .slider { position:absolute; cursor:pointer; inset:0; background:#D6D3D1; border-radius:999px; transition:.2s; }
    .slider:before { content:""; position:absolute; height:20px; width:20px; left:3px; bottom:3px; background:#FFF; border-radius:50%; transition:.2s; box-shadow:0 1px 3px rgba(0,0,0,.2); }
    .switch input:checked + .slider { background:var(--brand); }
    .switch input:checked + .slider:before { transform:translateX(20px); }
    .commercial-opts { margin-top:12px; padding-top:12px; border-top:1px solid var(--border); display:none; flex-direction:column; gap:10px; }
    .commercial-opts.open { display:flex; }
    .opt-card { display:flex; align-items:flex-start; gap:10px; padding:10px 12px; border:1px solid var(--border); border-radius:10px; background:#FFF; cursor:pointer; }
    .opt-card.disabled { opacity:.52; cursor:not-allowed; }
    .opt-desc { font-size:12.5px; color:var(--muted); margin-top:2px; line-height:1.4; }
    .promo-badge { display:none; padding:9px 12px; border-radius:10px; background:#EFF6FF; border:1px solid #BFDBFE; color:#1E40AF; font-size:13px; font-weight:700; }
    .promo-badge.show { display:block; }
    .legal-box { font-size:13px; color:#44403C; background:#FAFAF9; border:1px solid var(--border); border-radius:12px; padding:11px 14px; line-height:1.5; }
    .legal-box a { color:#047857; font-weight:700; }
    .hint-err { color:var(--err); font-size:12.5px; font-weight:700; margin-top:5px; display:none; }
    .hint-err.show { display:block; }
    .dur-pill { margin-top:8px; font-size:12.5px; color:var(--muted); text-align:center; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <div class="row">
        <div>
          <h1>Yuxivo TikTok Creator Studio</h1>
          <p class="sub">Production TikTok Direct Post & Multi-Channel Hub (127.0.0.1:4322)</p>
        </div>
        <a class="btn btn-tt" href="/login">+ Connect TikTok Account</a>
      </div>
      <div id="statusNote" class="note"></div>
    </div>

    <div class="card" id="directPostCard">
      <div class="row" style="margin-bottom:6px;">
        <div>
          <h2>Post to TikTok (Direct Post)</h2>
          <p class="sub">Publish original 9:16 videos directly to your TikTok account via TikTok Content Posting API (Direct Post).</p>
        </div>
        <button id="refreshCreatorBtn" class="btn-sm" type="button">Refresh Creator Info</button>
      </div>

      <div style="margin-top:14px;">
        <label class="field-label" for="dpChannelSelect">Target TikTok Creator Account</label>
        <select id="dpChannelSelect"></select>
      </div>

      <div id="creatorBanner" class="creator-banner" style="margin-top:12px;">
        <div class="ch-left">
          <img id="creatorAvatar" class="avatar" src="" alt="" style="display:none;" />
          <div>
            <div id="creatorNickname" style="font-weight:800;font-size:15px;color:#064E3B;">Loading creator info…</div>
            <div id="creatorMeta" class="creator-meta">Calling /v2/post/publish/creator_info/query/…</div>
          </div>
        </div>
        <span id="creatorMaxDurBadge" class="mono">Max duration: —</span>
      </div>
      <div id="creatorErr" class="note err"></div>

      <div class="grid-2">
        <div>
          <label class="field-label" for="dpVideoSelect">Select &amp; Preview Video (.mp4)</label>
          <select id="dpVideoSelect" style="margin-bottom:10px;"></select>
          <div class="preview-shell">
            <video id="dpVideoPreview" controls playsinline></video>
            <div id="dpPreviewEmpty" class="preview-empty">Select a rendered 9:16 MP4 video to review before posting.</div>
          </div>
          <div id="dpDurationInfo" class="dur-pill">Duration: —</div>
          <div id="dpDurationErr" class="hint-err"></div>
        </div>

        <div class="form-col">
          <div>
            <div class="row">
              <label class="field-label" for="dpCaption" style="margin:0;">Caption / Title</label>
              <span id="dpCharCount" style="font-size:12px;color:#57534E;">0 / 2200</span>
            </div>
            <textarea id="dpCaption" maxlength="2200" placeholder="Write your TikTok video caption and hashtags…" style="margin-top:6px;">Học tiếng Trung mỗi ngày cùng Yuxivo! #hoctiengtrung #tiengtrung #HSK #Yuxivo</textarea>
          </div>

          <div>
            <label class="field-label" for="dpPrivacy">Who can view this video (Privacy Status) *</label>
            <select id="dpPrivacy">
              <option value="">-- Select privacy status --</option>
            </select>
            <div id="dpPrivacyErr" class="hint-err"></div>
          </div>

          <div>
            <label class="field-label">Allow users to (Interaction Settings)</label>
            <div class="check-row">
              <label id="lblComment" class="check-item"><input id="dpComment" type="checkbox" /> <span>Comment</span></label>
              <label id="lblDuet" class="check-item"><input id="dpDuet" type="checkbox" /> <span>Duet</span></label>
              <label id="lblStitch" class="check-item"><input id="dpStitch" type="checkbox" /> <span>Stitch</span></label>
            </div>
            <div id="dpInteractionNote" style="font-size:12px;color:#57534E;margin-top:5px;">All interactions are off by default. Tick any interactions you want to allow.</div>
          </div>

          <div class="switch-box">
            <div class="switch-head">
              <div>
                <div style="font-weight:800;font-size:14px;">Disclose video content (Commercial Content)</div>
                <div style="font-size:12.5px;color:#57534E;margin-top:2px;">Turn on to disclose that this video promotes goods or services in exchange for something of value. Your video could promote yourself, a third party, or both.</div>
              </div>
              <label class="switch" aria-label="Disclose commercial content">
                <input id="dpCommercialToggle" type="checkbox" />
                <span class="slider"></span>
              </label>
            </div>

            <div id="dpCommercialOpts" class="commercial-opts">
              <label id="lblYourBrand" class="opt-card">
                <input id="dpYourBrand" type="checkbox" style="margin-top:3px;" />
                <div>
                  <div style="font-weight:700;font-size:13.5px;">Your Brand</div>
                  <div class="opt-desc">You are promoting yourself or your own business. This content will be classified as Brand Organic.</div>
                </div>
              </label>

              <label id="lblBrandedContent" class="opt-card" title="">
                <input id="dpBrandedContent" type="checkbox" style="margin-top:3px;" />
                <div>
                  <div style="font-weight:700;font-size:13.5px;">Branded Content</div>
                  <div class="opt-desc">You are promoting another brand or a third party. This content will be classified as Branded Content.</div>
                </div>
              </label>

              <div id="dpPromoBadge" class="promo-badge"></div>
              <div id="dpCommercialErr" class="hint-err"></div>
            </div>
          </div>

          <div id="dpLegalBox" class="legal-box">
            By posting, you agree to TikTok's <a href="https://www.tiktok.com/legal/page/global/music-usage-confirmation/en" target="_blank" rel="noopener noreferrer">Music Usage Confirmation</a>.
          </div>

          <div class="row" style="justify-content:flex-start;gap:12px;">
            <button id="dpPublishBtn" class="btn btn-tt" type="button" disabled>Publish to TikTok</button>
            <button id="dpDraftBtn" class="btn btn-outline" type="button" disabled>Send to TikTok Inbox (Draft)</button>
          </div>

          <div id="dpPublishStatus" class="note"></div>
        </div>
      </div>
    </div>

    <div class="card">
      <h2>Connected TikTok Channels (Multi-Channel Hub)</h2>
      <p class="sub">Channels set to <b>Auto ON</b> receive automatic cross-posts from Yuxivo. Channels set to <b>Paused</b> only publish when called explicitly by <code>openId</code>.</p>
      <div id="channels" class="channels"></div>
    </div>

    <div class="card">
      <h2>Manual OAuth Code Exchange (Fallback)</h2>
      <p class="sub">If the callback page displays an authorization code, paste the callback URL or code below:</p>
      <div class="row" style="margin-top:12px;">
        <input id="manualCode" type="text" placeholder="Paste code or https://thinhhoang1.github.io/yuxivo-studio/callback.html?code=..." style="flex:1;min-width:260px;" />
        <button id="exchangeBtn" class="btn btn-brand" type="button">Complete Connection</button>
      </div>
    </div>
  </div>

  <script>
    const statusNote = document.getElementById('statusNote');
    const channelsEl = document.getElementById('channels');
    const manualCodeEl = document.getElementById('manualCode');
    const exchangeBtn = document.getElementById('exchangeBtn');

    const dpChannelSelect = document.getElementById('dpChannelSelect');
    const refreshCreatorBtn = document.getElementById('refreshCreatorBtn');
    const creatorAvatar = document.getElementById('creatorAvatar');
    const creatorNickname = document.getElementById('creatorNickname');
    const creatorMeta = document.getElementById('creatorMeta');
    const creatorMaxDurBadge = document.getElementById('creatorMaxDurBadge');
    const creatorErr = document.getElementById('creatorErr');

    const dpVideoSelect = document.getElementById('dpVideoSelect');
    const dpVideoPreview = document.getElementById('dpVideoPreview');
    const dpPreviewEmpty = document.getElementById('dpPreviewEmpty');
    const dpDurationInfo = document.getElementById('dpDurationInfo');
    const dpDurationErr = document.getElementById('dpDurationErr');

    const dpCaption = document.getElementById('dpCaption');
    const dpCharCount = document.getElementById('dpCharCount');
    const dpPrivacy = document.getElementById('dpPrivacy');
    const dpPrivacyErr = document.getElementById('dpPrivacyErr');

    const dpComment = document.getElementById('dpComment');
    const dpDuet = document.getElementById('dpDuet');
    const dpStitch = document.getElementById('dpStitch');
    const lblComment = document.getElementById('lblComment');
    const lblDuet = document.getElementById('lblDuet');
    const lblStitch = document.getElementById('lblStitch');

    const dpCommercialToggle = document.getElementById('dpCommercialToggle');
    const dpCommercialOpts = document.getElementById('dpCommercialOpts');
    const dpYourBrand = document.getElementById('dpYourBrand');
    const dpBrandedContent = document.getElementById('dpBrandedContent');
    const lblBrandedContent = document.getElementById('lblBrandedContent');
    const dpPromoBadge = document.getElementById('dpPromoBadge');
    const dpCommercialErr = document.getElementById('dpCommercialErr');
    const dpLegalBox = document.getElementById('dpLegalBox');

    const dpPublishBtn = document.getElementById('dpPublishBtn');
    const dpDraftBtn = document.getElementById('dpDraftBtn');
    const dpPublishStatus = document.getElementById('dpPublishStatus');

    const PRIVACY_LABELS = {
      PUBLIC_TO_EVERYONE: 'Public to everyone',
      MUTUAL_FOLLOW_FRIENDS: 'Mutual follow friends',
      FOLLOWER_OF_CREATOR: 'Followers of creator',
      SELF_ONLY: 'Only me (Self only)',
    };

    let currentAccounts = [];
    let currentCreatorInfo = null;
    let currentVideoDurationSec = 0;
    let isPublishing = false;

    function setNote(kind, text) {
      statusNote.className = 'note ' + kind;
      statusNote.textContent = text;
    }

    function setPublishStatus(kind, text) {
      dpPublishStatus.className = 'note ' + kind;
      dpPublishStatus.textContent = text;
    }

    function setErr(el, text) {
      if (text) {
        el.textContent = text;
        el.classList.add('show');
      } else {
        el.textContent = '';
        el.classList.remove('show');
      }
    }

    function updateLegalText() {
      dpLegalBox.innerHTML = '';
      if (dpCommercialToggle.checked && dpBrandedContent.checked) {
        dpLegalBox.append("By posting, you agree to TikTok's ");
        const a1 = document.createElement('a');
        a1.href = 'https://www.tiktok.com/legal/page/global/bc-policy/en';
        a1.target = '_blank';
        a1.rel = 'noopener noreferrer';
        a1.textContent = 'Branded Content Policy';
        dpLegalBox.append(a1, ' and ');
        const a2 = document.createElement('a');
        a2.href = 'https://www.tiktok.com/legal/page/global/music-usage-confirmation/en';
        a2.target = '_blank';
        a2.rel = 'noopener noreferrer';
        a2.textContent = 'Music Usage Confirmation';
        dpLegalBox.append(a2, '.');
      } else {
        dpLegalBox.append("By posting, you agree to TikTok's ");
        const a = document.createElement('a');
        a.href = 'https://www.tiktok.com/legal/page/global/music-usage-confirmation/en';
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        a.textContent = 'Music Usage Confirmation';
        dpLegalBox.append(a, '.');
      }
    }

    function syncFormRules() {
      dpCharCount.textContent = dpCaption.value.length + ' / 2200';
      const hasAccount = Boolean(dpChannelSelect.value);
      const hasVideo = Boolean(dpVideoSelect.value);
      const privacy = dpPrivacy.value;

      // Duration check against creator_info.maxVideoPostDurationSec
      let durationValid = true;
      const maxDur = currentCreatorInfo?.maxVideoPostDurationSec || 0;
      if (maxDur > 0 && currentVideoDurationSec > maxDur) {
        durationValid = false;
        setErr(dpDurationErr, 'Video duration (' + Math.ceil(currentVideoDurationSec) + 's) exceeds this account max limit (' + maxDur + 's).');
      } else {
        setErr(dpDurationErr, '');
      }

      // Commercial disclosure rules (TikTok Content Sharing Guidelines)
      const commOn = dpCommercialToggle.checked;
      dpCommercialOpts.classList.toggle('open', commOn);
      if (!commOn) {
        dpYourBrand.checked = false;
        dpBrandedContent.checked = false;
      }

      // Branded Content cannot be SELF_ONLY (enforce in both directions)
      const selfOnlyOpt = Array.from(dpPrivacy.options).find((o) => o.value === 'SELF_ONLY');
      const brandedChecked = commOn && dpBrandedContent.checked;
      const yourBrandChecked = commOn && dpYourBrand.checked;

      if (selfOnlyOpt) {
        selfOnlyOpt.disabled = brandedChecked;
        selfOnlyOpt.textContent = brandedChecked
          ? 'Only me (Self only) — Unavailable for Branded Content'
          : PRIVACY_LABELS.SELF_ONLY;
      }

      const isSelfOnly = privacy === 'SELF_ONLY';
      dpBrandedContent.disabled = isSelfOnly;
      lblBrandedContent.classList.toggle('disabled', isSelfOnly);
      lblBrandedContent.title = isSelfOnly ? 'Branded content visibility cannot be set to private.' : '';

      let commercialValid = true;
      if (commOn) {
        if (!yourBrandChecked && !brandedChecked) {
          commercialValid = false;
          setErr(dpCommercialErr, 'You need to indicate if your content promotes yourself, a third party, or both.');
          dpPromoBadge.classList.remove('show');
        } else if (brandedChecked && isSelfOnly) {
          commercialValid = false;
          setErr(dpCommercialErr, 'Branded content visibility cannot be set to private. Please select Public or Friends.');
          dpPromoBadge.classList.remove('show');
        } else {
          setErr(dpCommercialErr, '');
          dpPromoBadge.classList.add('show');
          dpPromoBadge.textContent = brandedChecked
            ? 'Label preview: Your video will be labeled as "Paid partnership".'
            : 'Label preview: Your video will be labeled as "Promotional content".';
        }
      } else {
        setErr(dpCommercialErr, '');
        dpPromoBadge.classList.remove('show');
      }

      setErr(
        dpPrivacyErr,
        brandedChecked && isSelfOnly ? 'Branded content visibility cannot be set to private.' : '',
      );

      updateLegalText();

      const canDirectPublish =
        !isPublishing &&
        hasAccount &&
        Boolean(currentCreatorInfo) &&
        hasVideo &&
        durationValid &&
        Boolean(privacy) &&
        commercialValid;

      dpPublishBtn.disabled = !canDirectPublish;
      dpPublishBtn.title = !canDirectPublish && commOn && !yourBrandChecked && !brandedChecked
        ? 'You need to indicate if your content promotes yourself, a third party, or both.'
        : !privacy
          ? 'Please select a privacy status before posting.'
          : '';
      dpDraftBtn.disabled = isPublishing || !hasAccount || !hasVideo || !durationValid;
    }

    function applyCreatorInfo(info) {
      currentCreatorInfo = info;
      creatorErr.className = 'note err';
      creatorErr.textContent = '';

      if (!info) {
        creatorNickname.textContent = 'No creator info loaded';
        creatorMeta.textContent = 'Connect a TikTok account and click Refresh Creator Info.';
        creatorMaxDurBadge.textContent = 'Max duration: —';
        creatorAvatar.style.display = 'none';
        dpPrivacy.innerHTML = '<option value="">-- Select privacy status --</option>';
        syncFormRules();
        return;
      }

      creatorNickname.textContent = info.creatorNickname + (info.creatorUsername ? ' (@' + info.creatorUsername + ')' : '');
      creatorMeta.textContent = 'Verified live via /v2/post/publish/creator_info/query/ • Ready to configure post';
      creatorMaxDurBadge.textContent = 'Max duration: ' + info.maxVideoPostDurationSec + 's';
      if (info.creatorAvatarUrl) {
        creatorAvatar.src = info.creatorAvatarUrl;
        creatorAvatar.style.display = 'block';
      } else {
        creatorAvatar.style.display = 'none';
      }

      // Populate Privacy dropdown with NO default selected (mandatory TikTok guideline)
      dpPrivacy.innerHTML = '';
      const placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = '-- Select privacy status --';
      dpPrivacy.appendChild(placeholder);
      for (const opt of info.privacyLevelOptions || []) {
        const el = document.createElement('option');
        el.value = opt;
        el.textContent = PRIVACY_LABELS[opt] || opt;
        dpPrivacy.appendChild(el);
      }
      dpPrivacy.value = '';

      // Reset all 3 interaction checkboxes UNCHECKED by default; disable any disabled by creator settings
      dpComment.checked = false;
      dpDuet.checked = false;
      dpStitch.checked = false;

      dpComment.disabled = Boolean(info.commentDisabled);
      lblComment.classList.toggle('disabled', Boolean(info.commentDisabled));
      dpDuet.disabled = Boolean(info.duetDisabled);
      lblDuet.classList.toggle('disabled', Boolean(info.duetDisabled));
      dpStitch.disabled = Boolean(info.stitchDisabled);
      lblStitch.classList.toggle('disabled', Boolean(info.stitchDisabled));

      syncFormRules();
    }

    async function loadCreatorInfoForSelected() {
      const openId = dpChannelSelect.value;
      if (!openId) {
        applyCreatorInfo(null);
        return;
      }
      creatorNickname.textContent = 'Loading creator info…';
      creatorMeta.textContent = 'Querying TikTok creator_info for selected account…';
      creatorErr.style.display = 'none';
      try {
        const res = await fetch('/api/creator-info?openId=' + encodeURIComponent(openId));
        const data = await res.json();
        if (!res.ok || !data.ok || !data.creatorInfo) {
          throw new Error(data.error || 'Could not query TikTok creator_info');
        }
        applyCreatorInfo(data.creatorInfo);
      } catch (err) {
        applyCreatorInfo(null);
        creatorErr.className = 'note err';
        creatorErr.textContent = 'Creator Info Error: ' + err.message;
      }
    }

    function updateVideoPreview() {
      const name = dpVideoSelect.value;
      currentVideoDurationSec = 0;
      if (!name) {
        dpVideoPreview.style.display = 'none';
        dpVideoPreview.removeAttribute('src');
        dpPreviewEmpty.style.display = 'block';
        dpDurationInfo.textContent = 'Duration: —';
        syncFormRules();
        return;
      }
      dpVideoPreview.src = '/api/video?name=' + encodeURIComponent(name);
      dpVideoPreview.style.display = 'block';
      dpPreviewEmpty.style.display = 'none';
      dpDurationInfo.textContent = 'Loading video metadata…';
      syncFormRules();
    }

    dpVideoPreview.addEventListener('loadedmetadata', () => {
      currentVideoDurationSec = Number(dpVideoPreview.duration) || 0;
      dpDurationInfo.textContent = 'Video duration: ' + currentVideoDurationSec.toFixed(1) + 's';
      syncFormRules();
    });

    async function loadVideos() {
      const res = await fetch('/api/status');
      const data = await res.json();
      const vids = data.videos || [];
      dpVideoSelect.innerHTML = '';
      if (vids.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No MP4 files found in data/output';
        dpVideoSelect.appendChild(opt);
      } else {
        const firstOpt = document.createElement('option');
        firstOpt.value = '';
        firstOpt.textContent = '-- Select a video to preview & publish --';
        dpVideoSelect.appendChild(firstOpt);
        for (const v of vids) {
          const opt = document.createElement('option');
          opt.value = v.name;
          opt.textContent = v.name + ' (' + v.sizeMb + ' MB)';
          dpVideoSelect.appendChild(opt);
        }
      }
      updateVideoPreview();
    }

    async function loadAccounts() {
      const res = await fetch('/api/accounts');
      const data = await res.json();
      const accounts = data.accounts || [];
      currentAccounts = accounts;

      // Populate Target Account selector for Direct Post
      const prevSelected = dpChannelSelect.value;
      dpChannelSelect.innerHTML = '';
      if (accounts.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No TikTok accounts connected yet';
        dpChannelSelect.appendChild(opt);
      } else {
        for (const acc of accounts) {
          const opt = document.createElement('option');
          opt.value = acc.openId;
          opt.textContent = (acc.displayName || 'TikTok Channel') + (acc.username ? ' (@' + acc.username + ')' : '');
          dpChannelSelect.appendChild(opt);
        }
        if (prevSelected && accounts.some((a) => a.openId === prevSelected)) {
          dpChannelSelect.value = prevSelected;
        }
      }

      // Render Multi-Channel Management Cards
      channelsEl.innerHTML = '';
      if (accounts.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'sub';
        empty.textContent = 'No connected TikTok channels yet. Click "+ Connect TikTok Account" above.';
        channelsEl.appendChild(empty);
        applyCreatorInfo(null);
        return;
      }

      for (const acc of accounts) {
        const row = document.createElement('div');
        row.className = 'ch' + (acc.enabled ? '' : ' paused');

        const left = document.createElement('div');
        left.className = 'ch-left';
        if (acc.avatarUrl) {
          const img = document.createElement('img');
          img.className = 'avatar';
          img.src = acc.avatarUrl;
          img.alt = '';
          left.appendChild(img);
        }
        const info = document.createElement('div');
        const title = document.createElement('div');
        title.style.fontWeight = '800';
        title.textContent = (acc.displayName || 'TikTok Channel') + (acc.username ? ' (@' + acc.username + ')' : '');
        const meta = document.createElement('div');
        meta.style.marginTop = '4px';
        const codeSpan = document.createElement('span');
        codeSpan.className = 'mono';
        codeSpan.textContent = acc.openId;
        meta.appendChild(codeSpan);
        info.appendChild(title);
        info.appendChild(meta);
        left.appendChild(info);

        const actions = document.createElement('div');
        actions.style.display = 'flex';
        actions.style.gap = '8px';
        actions.style.flexWrap = 'wrap';

        const copyBtn = document.createElement('button');
        copyBtn.className = 'btn-sm';
        copyBtn.textContent = 'Copy openId';
        copyBtn.onclick = async () => {
          await navigator.clipboard.writeText(acc.openId);
          setNote('ok', 'Copied openId: ' + acc.openId);
        };

        const toggleBtn = document.createElement('button');
        toggleBtn.className = 'btn-sm ' + (acc.enabled ? 'on' : 'off');
        toggleBtn.textContent = acc.enabled ? 'Auto ON (Yuxivo)' : 'Paused (Explicit openId only)';
        toggleBtn.onclick = async () => {
          await fetch('/api/accounts/toggle', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ openId: acc.openId, enabled: !acc.enabled }),
          });
          await loadAccounts();
        };

        const delBtn = document.createElement('button');
        delBtn.className = 'btn-sm del';
        delBtn.textContent = 'Remove';
        delBtn.onclick = async () => {
          await fetch('/api/accounts/remove', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ openId: acc.openId }),
          });
          await loadAccounts();
        };

        actions.appendChild(copyBtn);
        actions.appendChild(toggleBtn);
        actions.appendChild(delBtn);

        row.appendChild(left);
        row.appendChild(actions);
        channelsEl.appendChild(row);
      }

      await loadCreatorInfoForSelected();
    }

    async function publishVideo(mode) {
      isPublishing = true;
      syncFormRules();
      setPublishStatus(
        'info',
        mode === 'direct'
          ? 'Step 1/2: Initializing Direct Post & uploading video chunks to TikTok… Please wait while TikTok processes the video.'
          : 'Uploading video chunks to TikTok Creator Inbox (Draft)… Please wait.',
      );

      try {
        const res = await fetch('/api/publish', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            openId: dpChannelSelect.value,
            videoName: dpVideoSelect.value,
            caption: dpCaption.value,
            mode,
            privacyLevel: dpPrivacy.value || 'SELF_ONLY',
            disableComment: !dpComment.checked,
            disableDuet: !dpDuet.checked,
            disableStitch: !dpStitch.checked,
            brandOrganicToggle: dpCommercialToggle.checked && dpYourBrand.checked,
            brandContentToggle: dpCommercialToggle.checked && dpBrandedContent.checked,
            fallbackToDraft: mode !== 'direct',
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.ok || !data.result) {
          throw new Error(data.error || 'TikTok upload failed');
        }
        const r = data.result;
        if (r.status === 'PUBLISH_COMPLETE' || r.status === 'SEND_TO_USER_INBOX') {
          setPublishStatus(
            'ok',
            'Success! Mode: ' + r.mode + ' • Status: ' + r.status + ' • Publish ID: ' + r.publishId +
              ' — Note: It may take a few minutes for TikTok to finish processing and display your video on your profile/inbox.',
          );
        } else {
          setPublishStatus(
            'info',
            'Submitted to TikTok! Mode: ' + r.mode + ' • Current Status: ' + r.status + ' • Publish ID: ' + r.publishId +
              ' — Checking processing status… It may take a few minutes for your video to appear on your TikTok profile.',
          );
          // Poll one extra status update cleanly for visual confirmation
          setTimeout(async () => {
            try {
              const stRes = await fetch(
                '/api/publish-status?publishId=' + encodeURIComponent(r.publishId) + '&openId=' + encodeURIComponent(dpChannelSelect.value),
              );
              const stData = await stRes.json();
              if (stData.ok && stData.status) {
                setPublishStatus(
                  stData.status === 'FAILED' ? 'err' : 'ok',
                  'TikTok Status Update: ' + stData.status + (stData.failReason ? ' (' + stData.failReason + ')' : '') +
                    ' • Publish ID: ' + r.publishId + ' — It may take a few minutes to appear on your TikTok profile.',
                );
              }
            } catch {}
          }, 4000);
        }
      } catch (err) {
        setPublishStatus('err', 'Publish error: ' + err.message);
      } finally {
        isPublishing = false;
        syncFormRules();
      }
    }

    dpChannelSelect.addEventListener('change', loadCreatorInfoForSelected);
    refreshCreatorBtn.addEventListener('click', loadCreatorInfoForSelected);
    dpVideoSelect.addEventListener('change', updateVideoPreview);
    dpCaption.addEventListener('input', syncFormRules);
    dpPrivacy.addEventListener('change', syncFormRules);
    dpComment.addEventListener('change', syncFormRules);
    dpDuet.addEventListener('change', syncFormRules);
    dpStitch.addEventListener('change', syncFormRules);
    dpCommercialToggle.addEventListener('change', syncFormRules);
    dpYourBrand.addEventListener('change', syncFormRules);
    dpBrandedContent.addEventListener('change', syncFormRules);

    dpPublishBtn.addEventListener('click', () => publishVideo('direct'));
    dpDraftBtn.addEventListener('click', () => publishVideo('draft'));

    exchangeBtn.addEventListener('click', async () => {
      const raw = manualCodeEl.value.trim();
      if (!raw) return;
      let code = raw;
      let state = '';
      if (raw.includes('code=')) {
        try {
          const u = new URL(raw);
          code = u.searchParams.get('code') || raw;
          state = u.searchParams.get('state') || '';
        } catch {}
      }
      setNote('info', 'Exchanging authorization code for Production token…');
      const res = await fetch('/api/exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, state }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        setNote('err', 'Connection error: ' + (data.error || 'Unknown error'));
        return;
      }
      manualCodeEl.value = '';
      setNote('ok', 'Connected TikTok channel: ' + (data.profile?.displayName || 'TikTok Channel'));
      await loadAccounts();
    });

    const params = new URLSearchParams(window.location.search);
    if (params.get('connected') === '1') {
      setNote('ok', 'TikTok channel connected successfully!');
    } else if (params.get('error')) {
      setNote('err', 'TikTok OAuth error: ' + params.get('error'));
    }
    loadVideos();
    loadAccounts();
  </script>
</body>
</html>`;
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > 256_000) throw new Error('Payload too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}

/**
 * Local loopback-only API bridge (127.0.0.1:4322) so the verified GitHub Pages UI
 * (`https://thinhhoang1.github.io/yuxivo-studio/`) can run real TikTok OAuth + Video Publishing
 * for App Review Demo recording while keeping TIKTOK_CLIENT_SECRET strictly on localhost!
 */
export class TikTokStudioBridgeServer {
  private server: http.Server | null = null;
  private readonly pendingStates = new Set<string>();

  constructor(
    private readonly config: BotConfig,
    private readonly client: TikTokClient,
    private readonly port = 4322,
  ) {}

  private listOutputVideos(): Array<{ name: string; sizeMb: string; mtimeMs: number }> {
    const dir = this.config.paths.outputDir;
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.mp4'))
      .map((e) => {
        const stat = fs.statSync(path.join(dir, e.name));
        return {
          name: e.name,
          sizeMb: (stat.size / (1024 * 1024)).toFixed(1),
          mtimeMs: stat.mtimeMs,
        };
      })
      .filter((v) => Number(v.sizeMb) > 0.1)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, 20);
  }

  private resolveSafeVideoPath(rawName: string): string | null {
    const base = path.basename(rawName || '');
    if (!base || !base.toLowerCase().endsWith('.mp4')) return null;
    const outputRoot = path.resolve(this.config.paths.outputDir);
    const full = path.resolve(outputRoot, base);
    if (!full.startsWith(outputRoot + path.sep)) return null;
    return fs.existsSync(full) ? full : null;
  }

  /**
   * Resolves an absolute `.mp4` path for server-to-server localhost callers (e.g. `D:\chinese content automation`
   * publishing to Tàu Nhanh Review or HTH Animation via explicit `openId`).
   * Strictly rejects any browser cross-origin request (`Origin` header present) and confines paths
   * (after resolving symlinks) to the explicit local studio whitelist.
   */
  private resolveSafeLocalVideoPath(rawPath: string, req: IncomingMessage): string | null {
    if (req.headers.origin) return null;
    const trimmed = (rawPath || '').trim();
    if (!trimmed || !trimmed.toLowerCase().endsWith('.mp4')) return null;
    const resolved = path.resolve(trimmed);
    if (!fs.existsSync(resolved)) return null;

    let realFile: string;
    try {
      const st = fs.statSync(resolved);
      if (!st.isFile()) return null;
      realFile = fs.realpathSync(resolved);
    } catch {
      return null;
    }

    const allowedRoots = [
      this.config.paths.outputDir,
      'D:\\Yuxivo-Fanpage-Bot\\output',
      'D:\\chinese content automation\\output',
      'D:\\chinese content automation\\workspace',
      'D:\\hth-animation-studio\\videos',
    ].map((root) => path.resolve(root).toLowerCase() + path.sep);

    const normalizedFile = realFile.toLowerCase();
    return allowedRoots.some((rootPrefix) => normalizedFile.startsWith(rootPrefix))
      ? realFile
      : null;
  }

  async start(): Promise<string> {
    if (this.server) return `http://127.0.0.1:${this.port}`;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.port, '127.0.0.1', () => resolve());
    });
    return `http://127.0.0.1:${this.port}`;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setCorsAndSecurityHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);

    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('X-Frame-Options', 'DENY');
        res.end(renderLocalHubHtml());
        return;
      }

      if (req.method === 'GET' && url.pathname === '/login') {
        const { url: authUrl, state } = this.client.buildAuthorizeUrl();
        this.pendingStates.add(state);
        res.statusCode = 302;
        res.setHeader('Location', authUrl);
        res.end();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/callback') {
        const code = (url.searchParams.get('code') || '').trim();
        const state = (url.searchParams.get('state') || '').trim();
        if (!code) {
          res.statusCode = 302;
          res.setHeader('Location', '/?error=missing_code');
          res.end();
          return;
        }
        if (this.pendingStates.size > 0 && state && !this.pendingStates.has(state)) {
          res.statusCode = 302;
          res.setHeader('Location', '/?error=invalid_state');
          res.end();
          return;
        }
        if (state) this.pendingStates.delete(state);
        const tokens = await this.client.exchangeCodeForTokens(code);
        await this.client.getUserProfile(tokens.openId).catch(() => null);
        await this.client.queryCreatorInfo(tokens.openId).catch(() => null);
        res.statusCode = 302;
        res.setHeader('Location', '/?connected=1');
        res.end();
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/status') {
        let profile = null;
        let creatorInfo = null;
        let authError: string | undefined;

        if (this.client.isConfigured) {
          try {
            profile = await this.client.getUserProfile();
            creatorInfo = await this.client.queryCreatorInfo();
          } catch (err) {
            authError = (err as Error).message;
          }
        }

        const accounts = this.client.listAccounts();
        sendJson(res, 200, {
          ok: true,
          hasAppCredentials: this.client.hasAppCredentials,
          connected: Boolean(profile) || accounts.length > 0,
          profile,
          creatorInfo,
          accounts,
          authError,
          videos: this.listOutputVideos(),
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/auth-url') {
        const { url: authUrl, state } = this.client.buildAuthorizeUrl();
        this.pendingStates.add(state);
        sendJson(res, 200, { ok: true, authUrl, state });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/exchange') {
        const body = await readJsonBody(req);
        const code = String(body.code || '').trim();
        const state = String(body.state || '').trim();
        const expectedOpenId = String(body.expectedOpenId || '').trim();
        if (!code) {
          sendJson(res, 400, { ok: false, error: 'Missing authorization code' });
          return;
        }
        if (this.pendingStates.size > 0 && state && !this.pendingStates.has(state)) {
          sendJson(res, 400, { ok: false, error: 'Invalid OAuth state' });
          return;
        }
        if (state) this.pendingStates.delete(state);

        const tokens = await this.client.exchangeCodeForTokens(code, expectedOpenId || undefined);
        const profile = await this.client.getUserProfile(tokens.openId);
        const creatorInfo = await this.client.queryCreatorInfo(tokens.openId).catch(() => null);
        const accounts = this.client.listAccounts();
        sendJson(res, 200, { ok: true, profile, creatorInfo, accounts });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/accounts') {
        sendJson(res, 200, { ok: true, accounts: this.client.listAccounts() });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/creator-info') {
        const openId = (url.searchParams.get('openId') || '').trim();
        const creatorInfo = await this.client.queryCreatorInfo(openId || undefined);
        sendJson(res, 200, { ok: true, openId: openId || undefined, creatorInfo });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/publish-status') {
        const publishId = (url.searchParams.get('publishId') || '').trim();
        const openId = (url.searchParams.get('openId') || '').trim();
        if (!publishId) {
          sendJson(res, 400, { ok: false, error: 'Missing publishId' });
          return;
        }
        const statusInfo = await this.client.fetchPublishStatus(publishId, openId || undefined);
        sendJson(res, 200, { ok: true, ...statusInfo });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/accounts/toggle') {
        const body = await readJsonBody(req);
        const openId = String(body.openId || '').trim();
        const enabled = Boolean(body.enabled);
        const updated = this.client.toggleAccount(openId, enabled);
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'TikTok channel not found' });
          return;
        }
        sendJson(res, 200, { ok: true, account: updated, accounts: this.client.listAccounts() });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/accounts/remove') {
        const body = await readJsonBody(req);
        const openId = String(body.openId || '').trim();
        const removed = this.client.removeAccount(openId);
        if (!removed) {
          sendJson(res, 404, { ok: false, error: 'TikTok channel not found' });
          return;
        }
        sendJson(res, 200, { ok: true, accounts: this.client.listAccounts() });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/video') {
        const safePath = this.resolveSafeVideoPath(url.searchParams.get('name') || '');
        if (!safePath) {
          sendJson(res, 404, { ok: false, error: 'Video not found' });
          return;
        }
        const stat = fs.statSync(safePath);
        const range = req.headers.range;
        if (range) {
          const match = /bytes=(\d+)-(\d*)/.exec(range);
          const start = match ? Number(match[1]) : 0;
          const end = match && match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
          res.statusCode = 206;
          res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Length', String(end - start + 1));
          res.setHeader('Content-Type', 'video/mp4');
          fs.createReadStream(safePath, { start, end }).pipe(res);
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', 'video/mp4');
        fs.createReadStream(safePath).pipe(res);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/publish') {
        const body = await readJsonBody(req);
        const rawVideoPath = typeof body.videoPath === 'string' ? body.videoPath.trim() : '';
        const rawVideoName = typeof body.videoName === 'string' ? body.videoName.trim() : '';
        const safePath = rawVideoPath
          ? this.resolveSafeLocalVideoPath(rawVideoPath, req)
          : this.resolveSafeVideoPath(rawVideoName);
        if (!safePath) {
          sendJson(res, 400, {
            ok: false,
            error: rawVideoPath
              ? 'videoPath rejected: requires server-to-server localhost call (no Origin header) and an existing .mp4 inside whitelisted studio directories'
              : 'Invalid or missing video file',
          });
          return;
        }
        const caption = String(body.caption || 'Học Tiếng Trung cùng Yuxivo #hoctiengtrung #HSK');
        const mode: TikTokPostMode = body.mode === 'direct' ? 'direct' : 'draft';
        const privacyLevel = (body.privacyLevel || 'SELF_ONLY') as TikTokPrivacyLevel;
        const targetOpenId = String(body.openId || '').trim();
        const brandContentToggle = Boolean(body.brandContentToggle);
        const brandOrganicToggle = Boolean(body.brandOrganicToggle);
        const fallbackToDraftOnUnaudited = body.fallbackToDraft !== false;

        if (mode === 'direct' && brandContentToggle && privacyLevel === 'SELF_ONLY') {
          sendJson(res, 400, {
            ok: false,
            error: 'Branded content visibility cannot be set to private.',
          });
          return;
        }

        if (targetOpenId === 'all') {
          const results = await this.client.uploadVideoToAllEnabledAccounts({
            videoPath: safePath,
            caption,
            mode,
            privacyLevel,
            disableComment: Boolean(body.disableComment),
            disableDuet: Boolean(body.disableDuet),
            disableStitch: Boolean(body.disableStitch),
            pollStatus: true,
          });
          sendJson(res, 200, { ok: true, results, result: results.find((r) => r.ok)?.result });
          return;
        }

        // Explicit openId publishes directly to that channel even if `enabled: false` (cross-repo isolation!)
        const result = await this.client.uploadVideo({
          videoPath: safePath,
          caption,
          ...(targetOpenId ? { openId: targetOpenId } : {}),
          mode,
          privacyLevel,
          disableComment: Boolean(body.disableComment),
          disableDuet: Boolean(body.disableDuet),
          disableStitch: Boolean(body.disableStitch),
          brandContentToggle,
          brandOrganicToggle,
          fallbackToDraftOnUnaudited,
          pollStatus: true,
        });
        sendJson(res, 200, { ok: true, result });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: (err as Error).message });
    }
  }
}
