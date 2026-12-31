/**
 * RavenVault Episodic Extractor: Byte-capped OpenAI-compatible extractor transport and secret redaction.
 */
import { sanitizeInlineText } from '../doc-compiler.mjs';
import {
    clamp,
    MAX_TRANSPORT_ERROR_BYTES,
    MAX_TRANSPORT_RESPONSE_BYTES,
    toFiniteNumber,
} from './prompts.mjs';

const SENSITIVE_QUERY_PARAM_RE = /(?:api[-_]?key|key|token|auth|secret|password|passwd|pwd|sig|signature|credential|bearer|session)/i;

function redactApiKey(rawMessage, rawApiKey = '', extraSecrets = []) {
    let msg = sanitizeInlineText(rawMessage);
    const secrets = [];
    if (typeof rawApiKey === 'string' && rawApiKey) {
        secrets.push(rawApiKey);
    }
    if (Array.isArray(extraSecrets)) {
        for (const s of extraSecrets) {
            if (typeof s === 'string' && s) {
                secrets.push(s);
            }
        }
    }
    // Sort longer secrets first so full query strings / tokens redact cleanly before substrings.
    secrets.sort((a, b) => b.length - a.length);
    for (const secret of secrets) {
        const trimmed = secret.trim();
        if (secret && secret !== 'not-needed') {
            msg = msg.split(secret).join('[REDACTED]');
        }
        if (trimmed && trimmed !== 'not-needed') {
            if (trimmed !== secret) {
                msg = msg.split(trimmed).join('[REDACTED]');
            }
            if (trimmed.length >= 3) {
                const encoded = encodeURIComponent(trimmed);
                if (encoded && encoded !== trimmed) {
                    msg = msg.split(encoded).join('[REDACTED]');
                }
            }
        }
    }
    msg = msg
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED]@')
        .replace(/(https?:\/\/[^\s"'<>?#]+)\?[^\s"'<>#]*/gi, '$1?[REDACTED]')
        .replace(
            /([?&][A-Za-z0-9_.-]*?(?:api[-_]?key|key|token|auth|secret|password|passwd|pwd|sig|signature|credential|bearer|session)[A-Za-z0-9_.-]*=)[^&\s"'<>#]+/gi,
            '$1[REDACTED]',
        )
        .replace(
            /\b((?:api[-_]?key|apikey|access[-_]?token|auth[-_]?token|client[-_]?secret|secret[-_]?key)\s*[:=]\s*)[^\s,"'&<>]+/gi,
            '$1[REDACTED]',
        )
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/Basic\s+\S+/gi, 'Basic [REDACTED]')
        .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
        .replace(/\bAIza[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
    return msg.slice(0, 240);
}

async function readResponseTextCapped(resp, maxBytes, {
    signal = undefined,
    timeoutSignal = undefined,
    abortBody = null,
    truncateOnOverflow = false,
} = {}) {
    const contentLengthHeader = resp.headers?.get?.('content-length');
    if (!truncateOnOverflow && contentLengthHeader !== null && contentLengthHeader !== undefined && contentLengthHeader !== '') {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
            if (typeof abortBody === 'function') abortBody();
            try {
                await resp.body?.cancel?.();
            } catch {
                // Ignore cancel errors on oversized response.
            }
            const err = new Error(`Episodic extractor LLM response exceeded maximum size (${maxBytes} bytes).`);
            err.statusCode = 413;
            err.code = 'RESPONSE_TOO_LARGE';
            throw err;
        }
    }

    if (!resp.body || typeof resp.body.getReader !== 'function') {
        const text = await resp.text();
        const byteLen = Buffer.byteLength(text, 'utf8');
        if (byteLen > maxBytes) {
            if (truncateOnOverflow) {
                return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
            }
            const err = new Error(`Episodic extractor LLM response exceeded maximum size (${maxBytes} bytes).`);
            err.statusCode = 413;
            err.code = 'RESPONSE_TOO_LARGE';
            throw err;
        }
        return text;
    }

    const reader = resp.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
        while (true) {
            if (signal?.aborted) {
                const abortErr = new Error('Episodic extractor request aborted by caller.');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            if (timeoutSignal?.aborted) {
                const timeoutErr = new Error('Episodic extractor request timed out while reading response.');
                timeoutErr.statusCode = 504;
                throw timeoutErr;
            }
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            const buf = value instanceof Uint8Array ? value : Buffer.from(value);
            if (totalBytes + buf.byteLength > maxBytes) {
                const remaining = Math.max(0, maxBytes - totalBytes);
                if (truncateOnOverflow && remaining > 0) {
                    chunks.push(buf.subarray(0, remaining));
                    totalBytes += remaining;
                }
                if (typeof abortBody === 'function') abortBody();
                try {
                    await reader.cancel();
                } catch {
                    // Ignore cancel errors after abort.
                }
                if (truncateOnOverflow) {
                    break;
                }
                const err = new Error(`Episodic extractor LLM response exceeded maximum size (${maxBytes} bytes).`);
                err.statusCode = 413;
                err.code = 'RESPONSE_TOO_LARGE';
                throw err;
            }
            chunks.push(buf);
            totalBytes += buf.byteLength;
        }
    } finally {
        try {
            reader.releaseLock();
        } catch {
            // Lock may already be released.
        }
    }
    return Buffer.concat(chunks, totalBytes).toString('utf8');
}

/**
 * Creates a pluggable OpenAI-compatible `/v1/chat/completions` transport with
 * `reasoning_effort: "minimal"`, `redirect: 'error'`, timeout/abort support,
 * and Bearer API key redaction in all error paths.
 */
export function createOpenAiExtractorTransport({
    apiBaseUrl = 'http://127.0.0.1:5011/v1',
    apiKey = 'not-needed',
    model = '',
    maxTokens = 900,
    temperature = 0.1,
    requestTimeoutMs = 30_000,
    includeMeta = false,
} = {}) {
    const safeMaxTokens = clamp(Math.floor(toFiniteNumber(maxTokens, 900)), 64, 8_192);
    const safeTemperature = clamp(toFiniteNumber(temperature, 0.1), 0, 2);
    const safeTimeoutMs = clamp(Math.floor(toFiniteNumber(requestTimeoutMs, 30_000)), 100, 300_000);
    const safeModel = sanitizeInlineText(model);
    const rawKey = typeof apiKey === 'string' ? apiKey : '';

    return async function episodicOpenAiTransport({
        systemPrompt = '',
        userPrompt = '',
        maxTokens: callMaxTokens = undefined,
        signal = undefined,
    } = {}) {
        const effectiveMaxTokens = callMaxTokens !== undefined
            ? clamp(Math.floor(toFiniteNumber(callMaxTokens, safeMaxTokens)), 64, 8_192)
            : safeMaxTokens;
        let parsedUrl;
        try {
            parsedUrl = new URL(String(apiBaseUrl || 'http://127.0.0.1:5011/v1').trim());
        } catch {
            const err = new Error('Invalid extractor apiBaseUrl.');
            err.statusCode = 400;
            err.code = 'INVALID_EXTRACTOR_URL';
            throw err;
        }
        if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
            const err = new Error('Extractor apiBaseUrl must use http: or https:.');
            err.statusCode = 400;
            err.code = 'INVALID_EXTRACTOR_URL';
            throw err;
        }
        if (parsedUrl.username || parsedUrl.password) {
            const err = new Error('Extractor apiBaseUrl must not contain embedded userinfo credentials.');
            err.statusCode = 400;
            err.code = 'INVALID_EXTRACTOR_URL';
            throw err;
        }

        const extraSecrets = [];
        if (parsedUrl.search && parsedUrl.search.length > 1) {
            extraSecrets.push(parsedUrl.search);
            extraSecrets.push(parsedUrl.search.slice(1));
            for (const [paramKey, paramVal] of parsedUrl.searchParams.entries()) {
                const trimmedVal = String(paramVal ?? '').trim();
                if (!trimmedVal) continue;
                const isSensitiveKey = SENSITIVE_QUERY_PARAM_RE.test(paramKey);
                const isNonDateLongSecret = trimmedVal.length >= 8
                    && !/^\d{4}-\d{2}-\d{2}(?:-[A-Za-z0-9]+)?$/.test(trimmedVal);
                if (isSensitiveKey || isNonDateLongSecret) {
                    extraSecrets.push(trimmedVal);
                }
            }
        }

        const endpointUrl = new URL(parsedUrl.toString());
        endpointUrl.hash = '';
        endpointUrl.pathname = `${endpointUrl.pathname.replace(/\/+$/, '')}/chat/completions`;
        if (endpointUrl.search && endpointUrl.search.length > 1) {
            extraSecrets.push(endpointUrl.toString());
        }

        const headers = { 'Content-Type': 'application/json' };
        if (rawKey) {
            headers.Authorization = `Bearer ${rawKey}`;
        }

        const payload = {
            messages: [
                { role: 'system', content: String(systemPrompt ?? '') },
                { role: 'user', content: String(userPrompt ?? '') },
            ],
            temperature: safeTemperature,
            max_tokens: effectiveMaxTokens,
            reasoning_effort: 'minimal',
        };
        if (safeModel) {
            payload.model = safeModel;
        }

        const createCallerAbortError = () => {
            const reason = signal?.reason;
            if (reason instanceof Error && reason.name === 'AbortError') {
                return reason;
            }
            const abortErr = new Error('Episodic extractor request aborted by caller.');
            abortErr.name = 'AbortError';
            return abortErr;
        };

        if (signal?.aborted) {
            throw createCallerAbortError();
        }

        const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
        const bodyAbortCtrl = new AbortController();
        const combinedSignals = [timeoutSignal, bodyAbortCtrl.signal];
        if (signal) combinedSignals.push(signal);
        const combinedSignal = AbortSignal.any(combinedSignals);

        let resp;
        try {
            resp = await fetch(endpointUrl.toString(), {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                redirect: 'error',
                signal: combinedSignal,
            });
        } catch (err) {
            if (signal?.aborted) {
                throw createCallerAbortError();
            }
            const causeMsg = err?.cause?.message ? ` (${err.cause.message})` : '';
            const detail = redactApiKey(`${err?.message || err}${causeMsg}`, rawKey, extraSecrets);
            const wrapped = new Error(`Episodic extractor request failed: ${detail}`);
            wrapped.statusCode = timeoutSignal.aborted ? 504 : 502;
            throw wrapped;
        }

        if (!resp.ok) {
            let rawBody = '';
            try {
                rawBody = await readResponseTextCapped(resp, MAX_TRANSPORT_ERROR_BYTES, {
                    signal,
                    timeoutSignal,
                    abortBody: () => bodyAbortCtrl.abort(),
                    truncateOnOverflow: true,
                });
            } catch (err) {
                if (signal?.aborted) {
                    throw createCallerAbortError();
                }
                if (timeoutSignal.aborted || err?.statusCode === 504) {
                    const timeoutErr = new Error('Episodic extractor request timed out while reading error response.');
                    timeoutErr.statusCode = 504;
                    throw timeoutErr;
                }
                rawBody = '';
            }
            const errText = redactApiKey(rawBody, rawKey, extraSecrets);
            const err = new Error(`Episodic extractor LLM HTTP ${resp.status}${errText ? `: ${errText}` : ''}`);
            err.statusCode = 502;
            throw err;
        }

        let rawJsonText;
        try {
            rawJsonText = await readResponseTextCapped(resp, MAX_TRANSPORT_RESPONSE_BYTES, {
                signal,
                timeoutSignal,
                abortBody: () => bodyAbortCtrl.abort(),
                truncateOnOverflow: false,
            });
        } catch (err) {
            if (err?.code === 'RESPONSE_TOO_LARGE' || err?.statusCode === 413) {
                throw err;
            }
            if (signal?.aborted) {
                throw createCallerAbortError();
            }
            if (timeoutSignal.aborted || err?.statusCode === 504) {
                const timeoutErr = new Error('Episodic extractor request timed out while reading JSON response.');
                timeoutErr.statusCode = 504;
                throw timeoutErr;
            }
            const detail = redactApiKey(err?.message || String(err), rawKey, extraSecrets);
            const readErr = new Error(`Episodic extractor failed to read LLM response: ${detail}`);
            readErr.statusCode = 502;
            throw readErr;
        }

        let json;
        try {
            json = JSON.parse(rawJsonText);
        } catch {
            const parseErr = new Error('Episodic extractor LLM returned invalid JSON response.');
            parseErr.statusCode = 502;
            throw parseErr;
        }

        const choice = json?.choices?.[0];
        const content = choice?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
            const err = new Error('Episodic extractor LLM returned an empty completion.');
            err.statusCode = 502;
            throw err;
        }
        if (includeMeta) {
            const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason.trim() : '';
            return { content, finishReason };
        }
        return content;
    };
}
