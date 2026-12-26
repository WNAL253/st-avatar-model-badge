import {
    chat,
    eventSource,
    event_types,
    main_api,
    saveChatDebounced,
    saveSettingsDebounced,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { oai_settings } from '../../../openai.js';
import { getPresetManager } from '../../../preset-manager.js';

const EXTENSION_KEY = 'st_avatar_model_badge';
const SETTINGS_CONTAINER_ID = 'st_amb_settings_container';
const BADGE_CLASS = 'st-amb-badge';
const HOST_CLASS = 'st-amb-host';

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    showModel: true,
    showPreset: true,
    shortModelName: true,
    fallbackCurrentPreset: true,
});

let isGenerating = false;
let pendingPreset = '';
let pendingModel = '';
let observer = null;
let rafId = null;

function getSettings() {
    if (!extension_settings[EXTENSION_KEY] || typeof extension_settings[EXTENSION_KEY] !== 'object') {
        extension_settings[EXTENSION_KEY] = { ...DEFAULT_SETTINGS };
    }
    const settings = extension_settings[EXTENSION_KEY];
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
        if (typeof settings[key] !== 'boolean') {
            settings[key] = DEFAULT_SETTINGS[key];
        }
    }
    return settings;
}

function normalizePresetName(raw) {
    const clean = String(raw || '').trim().replace(/\.json$/i, '').trim();
    if (!clean || clean.toLowerCase() === 'gui') return '';
    return clean;
}

function getActivePresetName() {
    // 1. Preset manager for active API (then default).
    try {
        const manager = (main_api ? getPresetManager(main_api) : null) || getPresetManager();
        const selected = normalizePresetName(manager?.getSelectedPresetName?.());
        if (selected) return selected;
    } catch {
        // Continue to next fallback.
    }

    // 2. OpenAI / Chat Completion settings object.
    try {
        if (!main_api || main_api === 'openai') {
            const oaiName = normalizePresetName(oai_settings?.preset_settings_openai);
            if (oaiName) return oaiName;
        }
    } catch {
        // Continue to DOM fallback.
    }

    // 3. Matching select[data-preset-manager-for] element.
    try {
        if (main_api) {
            const selects = document.querySelectorAll('select[data-preset-manager-for]');
            for (const sel of selects) {
                const apis = String(sel.getAttribute('data-preset-manager-for') || '').split(',');
                if (!apis.includes(main_api)) continue;
                const opt = sel.querySelector('option:checked');
                const name = normalizePresetName(opt?.textContent || opt?.value);
                if (name) return name;
            }
        }
    } catch {
        // Continue to explicit selector fallback.
    }

    // 4. Explicit preset dropdown selectors.
    const selectIds = [
        '#settings_preset_openai',
        '#settings_preset_textgenerationwebui',
        '#settings_preset_novel',
        '#settings_preset_kobold',
    ];
    for (const selector of selectIds) {
        const opt = document.querySelector(`${selector} option:checked`);
        const name = normalizePresetName(opt?.textContent || opt?.value);
        if (name) return name;
    }
    return '';
}

function getActiveModelFallback() {
    try {
        const ctx = globalThis.SillyTavern?.getContext?.();
        if (typeof ctx?.getCurrentModel === 'function') {
            const m = ctx.getCurrentModel();
            if (typeof m === 'string' && m.trim()) return m.trim();
        }
    } catch {
        // Ignore and fall back to DOM controls.
    }

    const selectors = [
        '#model_openai_select',
        '#model_google_select',
        '#model_claude_select',
        '#model_mistralai_select',
        '#model_cohere_select',
        '#model_openrouter_select',
        '#model_deepseek_select',
        '#model_xai_select',
        '#model_groq_select',
        '#model_makersuite_select',
        '#custom_model_id',
    ];
    for (const selector of selectors) {
        const el = document.querySelector(selector);
        if (!el) continue;
        if (el.offsetParent === null && selector !== '#custom_model_id') continue;
        const val = typeof el.value === 'string' ? el.value.trim() : '';
        if (val) return val;
    }
    return '';
}

function formatModelName(rawModel, shortMode) {
    const clean = String(rawModel || '').trim();
    if (!clean) return '';
    if (!shortMode) return clean;
    // Strip common provider/path prefixes like `publishers/google/models/`, `models/`, `openai/`.
    let short = clean.replace(/^publishers\/[^/]+\/models\//i, '');
    short = short.replace(/^models\//i, '');
    const parts = short.split('/').filter(Boolean);
    if (parts.length > 1) {
        short = parts[parts.length - 1];
    }
    return short;
}

function getSwipeExtra(message) {
    if (!message || !Array.isArray(message.swipe_info)) return null;
    const idx = typeof message.swipe_id === 'number' ? message.swipe_id : 0;
    const info = message.swipe_info[idx];
    if (!info || typeof info !== 'object') return null;
    if (!info.extra || typeof info.extra !== 'object') {
        info.extra = {};
    }
    return info.extra;
}

function readMessageMeta(message, settings) {
    if (!message || typeof message !== 'object') {
        return { model: '', preset: '', presetIsFallback: false };
    }
    const swipeExtra = Array.isArray(message.swipe_info) && typeof message.swipe_id === 'number'
        ? message.swipe_info[message.swipe_id]?.extra
        : null;

    const rawModel = swipeExtra?.model || message.extra?.model || '';
    const storedPreset = normalizePresetName(swipeExtra?.st_amb_preset || message.extra?.st_amb_preset || '');
    let preset = storedPreset;
    let presetIsFallback = false;
    if (!preset && settings?.fallbackCurrentPreset) {
        preset = getActivePresetName();
        presetIsFallback = Boolean(preset);
    }
    return {
        model: String(rawModel || '').trim(),
        preset,
        presetIsFallback,
    };
}

function clearBadge(mesEl) {
    if (!mesEl) return;
    const badge = mesEl.querySelector(`.${BADGE_CLASS}`);
    if (badge) badge.remove();
    const avatar = mesEl.querySelector(`.mesAvatarWrapper .avatar.${HOST_CLASS}`);
    if (avatar) avatar.classList.remove(HOST_CLASS);
}

function renderMessageBadge(messageId) {
    const settings = getSettings();
    const mesEl = document.querySelector(`.mes[mesid="${messageId}"]`);
    if (!mesEl) return;

    if (!settings.enabled || mesEl.getAttribute('is_user') === 'true' || mesEl.getAttribute('is_system') === 'true') {
        clearBadge(mesEl);
        return;
    }

    const message = chat?.[Number(messageId)];
    if (!message || message.is_user || message.is_system) {
        clearBadge(mesEl);
        return;
    }

    const meta = readMessageMeta(message, settings);
    const modelText = settings.showModel ? formatModelName(meta.model, settings.shortModelName) : '';
    const presetText = settings.showPreset ? meta.preset : '';

    if (!modelText && !presetText) {
        clearBadge(mesEl);
        return;
    }

    const avatar = mesEl.querySelector('.mesAvatarWrapper .avatar');
    if (!avatar) return;

    avatar.classList.add(HOST_CLASS);

    let badge = avatar.querySelector(`.${BADGE_CLASS}`);
    if (!badge) {
        badge = document.createElement('div');
        badge.className = BADGE_CLASS;
        badge.addEventListener('click', (event) => {
            event.stopPropagation();
        });
        avatar.appendChild(badge);
    }

    const titleParts = [];
    if (meta.model) titleParts.push(`模型: ${meta.model}`);
    if (meta.preset) {
        titleParts.push(meta.presetIsFallback ? `预设(当前): ${meta.preset}` : `预设: ${meta.preset}`);
    }
    badge.title = titleParts.join('\n');

    badge.textContent = '';
    if (modelText) {
        const modelEl = document.createElement('span');
        modelEl.className = 'st-amb-line st-amb-model';
        modelEl.textContent = modelText;
        badge.appendChild(modelEl);
    }
    if (presetText) {
        const presetEl = document.createElement('span');
        presetEl.className = 'st-amb-line st-amb-preset';
        presetEl.textContent = presetText;
        badge.appendChild(presetEl);
    }
}

function renderAllVisibleBadges() {
    const mesEls = document.querySelectorAll('#chat .mes[mesid]');
    for (const el of mesEls) {
        const idAttr = el.getAttribute('mesid');
        if (idAttr !== null && idAttr !== '') {
            renderMessageBadge(idAttr);
        }
    }
}

function scheduleRenderAll() {
    if (rafId !== null) return;
    rafId = requestAnimationFrame(() => {
        rafId = null;
        renderAllVisibleBadges();
    });
}

function findLastAiMessageId() {
    if (!Array.isArray(chat)) return -1;
    for (let i = chat.length - 1; i >= 0; i--) {
        const m = chat[i];
        if (m && !m.is_user && !m.is_system) return i;
    }
    return -1;
}

function recordIncomingMetadata(messageId, type) {
    if (type === 'first_message') return;
    const idx = Number(messageId);
    const message = chat?.[idx];
    if (!message || message.is_user || message.is_system) return;

    if (!message.extra || typeof message.extra !== 'object') {
        message.extra = {};
    }

    let changed = false;
    const preset = normalizePresetName(pendingPreset || getActivePresetName());
    const fallbackModel = pendingModel || getActiveModelFallback();
    const swipeExtra = getSwipeExtra(message);

    if (preset) {
        if (message.extra.st_amb_preset !== preset) {
            message.extra.st_amb_preset = preset;
            changed = true;
        }
        if (swipeExtra && swipeExtra.st_amb_preset !== preset) {
            swipeExtra.st_amb_preset = preset;
            changed = true;
        }
    }

    const currentModel = message.extra.model || swipeExtra?.model || '';
    if (!currentModel && fallbackModel) {
        message.extra.model = fallbackModel;
        if (swipeExtra && !swipeExtra.model) {
            swipeExtra.model = fallbackModel;
        }
        changed = true;
    } else if (currentModel && swipeExtra && !swipeExtra.model) {
        swipeExtra.model = currentModel;
        changed = true;
    }

    if (changed) {
        saveChatDebounced();
    }
}

function mountSettingsPanel() {
    if (document.getElementById(SETTINGS_CONTAINER_ID)) return;
    const parent = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!parent) return;

    const settings = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = SETTINGS_CONTAINER_ID;
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>模型与预设标签</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <div class="st-amb-settings">
                <label><input type="checkbox" id="st_amb_enabled"><span>启用头像下方标签</span></label>
                <label><input type="checkbox" id="st_amb_show_model"><span>显示模型名称</span></label>
                <label><input type="checkbox" id="st_amb_show_preset"><span>显示预设名称</span></label>
                <label><input type="checkbox" id="st_amb_short_model"><span>简化模型名称（去掉厂商/路径前缀）</span></label>
                <label><input type="checkbox" id="st_amb_fallback_preset"><span>历史消息未记录预设时显示当前预设</span></label>
                <div class="st-amb-hint">每次 AI 新回复都会自动记录当时的模型与预设名并随聊天保存。历史消息若尚未记录预设，可按上方开关用当前预设补显。</div>
            </div>
        </div>
    `;
    parent.appendChild(wrapper);

    const bindings = [
        ['st_amb_enabled', 'enabled'],
        ['st_amb_show_model', 'showModel'],
        ['st_amb_show_preset', 'showPreset'],
        ['st_amb_short_model', 'shortModelName'],
        ['st_amb_fallback_preset', 'fallbackCurrentPreset'],
    ];
    for (const [id, key] of bindings) {
        const checkbox = wrapper.querySelector(`#${id}`);
        if (!(checkbox instanceof HTMLInputElement)) continue;
        checkbox.checked = Boolean(settings[key]);
        checkbox.addEventListener('change', () => {
            getSettings()[key] = checkbox.checked;
            saveSettingsDebounced();
            renderAllVisibleBadges();
        });
    }
}

function attachChatObserver() {
    if (observer) return;
    const chatEl = document.getElementById('chat');
    if (!chatEl || typeof MutationObserver !== 'function') return;

    observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
            if (m.addedNodes && m.addedNodes.length > 0) {
                scheduleRenderAll();
                return;
            }
        }
    });
    observer.observe(chatEl, { childList: true });
}

function bindEvents() {
    if (event_types.GENERATION_STARTED) {
        eventSource.on(event_types.GENERATION_STARTED, () => {
            isGenerating = true;
            pendingPreset = getActivePresetName();
            pendingModel = getActiveModelFallback();
        });
    }

    if (event_types.MESSAGE_RECEIVED) {
        eventSource.on(event_types.MESSAGE_RECEIVED, (messageId, type) => {
            recordIncomingMetadata(messageId, type);
            renderMessageBadge(messageId);
        });
    }

    if (event_types.CHARACTER_MESSAGE_RENDERED) {
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (messageId) => {
            if (isGenerating) {
                recordIncomingMetadata(messageId, 'normal');
            }
            renderMessageBadge(messageId);
        });
    }

    if (event_types.GENERATION_ENDED) {
        eventSource.on(event_types.GENERATION_ENDED, () => {
            const lastId = findLastAiMessageId();
            if (lastId >= 0) {
                const msg = chat[lastId];
                const swipeExtra = getSwipeExtra(msg);
                if (!msg?.extra?.st_amb_preset && !swipeExtra?.st_amb_preset) {
                    recordIncomingMetadata(lastId, 'normal');
                }
                renderMessageBadge(lastId);
            }
            isGenerating = false;
        });
    }

    for (const evt of [
        event_types.MESSAGE_SWIPED,
        event_types.MESSAGE_UPDATED,
    ]) {
        if (evt) {
            eventSource.on(evt, (messageId) => {
                renderMessageBadge(messageId);
            });
        }
    }

    if (event_types.CHAT_CHANGED) {
        eventSource.on(event_types.CHAT_CHANGED, () => {
            setTimeout(() => {
                attachChatObserver();
                renderAllVisibleBadges();
            }, 50);
        });
    }

    document.addEventListener('change', (event) => {
        const target = event.target;
        if (!(target instanceof HTMLSelectElement)) return;
        if (target.hasAttribute('data-preset-manager-for') || /^settings_preset_/.test(target.id)) {
            if (getSettings().fallbackCurrentPreset) {
                scheduleRenderAll();
            }
        }
    });
}

jQuery(() => {
    getSettings();
    mountSettingsPanel();
    bindEvents();
    attachChatObserver();
    renderAllVisibleBadges();
});
