/**
 * =============================================================================
 * RELIEFX PHASE 3 — LOCAL OFFLINE AUDIO STORAGE & SPEECH-TO-TEXT SERVICE
 *
 * 100% Local Offline Execution (Zero Cloud APIs):
 *   - Persists uploaded emergency audio safely under `uploads/emergency-audio/`
 *     with MIME/extension allowlist, size limit (15 MB), and SHA-256 integrity hash.
 *   - Primary local transcription: local `whisper` CLI (OpenAI Whisper offline).
 *   - Secondary local fallback (Windows `.wav` PCM): built-in Windows
 *     `System.Speech.Recognition.SpeechRecognitionEngine`.
 *   - NEVER fabricates transcripts when transcription fails; records honest
 *     failure status and error message in `emergency_report_audio`.
 * =============================================================================
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'emergency-audio');
const MAX_AUDIO_BYTES = 15 * 1024 * 1024; // 15 MB
const ALLOWED_MIME_TO_EXT = Object.freeze({
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/wave': '.wav',
    'audio/mpeg': '.mp3',
    'audio/mp3': '.mp3',
    'audio/mp4': '.m4a',
    'audio/x-m4a': '.m4a',
    'audio/ogg': '.ogg',
    'audio/webm': '.webm'
});

function ensureUploadDir() {
    if (!fs.existsSync(UPLOAD_DIR)) {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
}

function execFileAsync(bin, args, options = {}) {
    return new Promise((resolve, reject) => {
        execFile(bin, args, { windowsHide: true, timeout: options.timeout || 45000, maxBuffer: 5 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                err.stdout = stdout;
                err.stderr = stderr;
                return reject(err);
            }
            resolve({ stdout, stderr });
        });
    });
}

/**
 * Validates and persists a base64-encoded audio payload to local disk.
 */
function saveUploadedAudio({ audioBase64, originalFilename = 'emergency.wav', mimeType = 'audio/wav' }) {
    if (!audioBase64 || typeof audioBase64 !== 'string') {
        const err = new Error('audioBase64 payload is required');
        err.statusCode = 400;
        throw err;
    }

    const cleanedB64 = audioBase64.replace(/^data:audio\/[a-zA-Z0-9.+-]+;base64,/, '').trim();
    const normalizedMime = String(mimeType || 'audio/wav').split(';')[0].trim().toLowerCase();
    const ext = ALLOWED_MIME_TO_EXT[normalizedMime] || path.extname(String(originalFilename)).toLowerCase();

    if (!Object.values(ALLOWED_MIME_TO_EXT).includes(ext)) {
        const err = new Error(`Unsupported audio format '${normalizedMime}'. Allowed: WAV, MP3, M4A, OGG, WEBM.`);
        err.statusCode = 400;
        throw err;
    }

    const buffer = Buffer.from(cleanedB64, 'base64');
    if (buffer.length === 0) {
        const err = new Error('Uploaded audio file is empty');
        err.statusCode = 400;
        throw err;
    }
    if (buffer.length > MAX_AUDIO_BYTES) {
        const err = new Error(`Audio file exceeds maximum size of ${MAX_AUDIO_BYTES / (1024 * 1024)} MB`);
        err.statusCode = 413;
        throw err;
    }

    ensureUploadDir();
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const storedFilename = `${Date.now()}_${sha256.slice(0, 12)}${ext}`;
    const fullPath = path.join(UPLOAD_DIR, storedFilename);
    fs.writeFileSync(fullPath, buffer);

    return {
        storedFilename,
        fullPath,
        originalFilename: path.basename(String(originalFilename || storedFilename)).slice(0, 255),
        mimeType: normalizedMime,
        fileSizeBytes: buffer.length,
        sha256Hash: sha256
    };
}

/**
 * Attempts local transcription via `whisper` CLI first, then Windows System.Speech for `.wav`.
 */
async function transcribeLocalAudioFile(fullPath, { timeoutMs = 45000, whisperModel = process.env.WHISPER_MODEL || 'tiny', disableEngines = false } = {}) {
    if (disableEngines) {
        return {
            ok: false,
            engine: 'disabled_for_test',
            transcript: null,
            error: 'Local speech-to-text engine unavailable'
        };
    }

    const outDir = path.dirname(fullPath);
    const baseName = path.basename(fullPath, path.extname(fullPath));
    const expectedTxt = path.join(outDir, `${baseName}.txt`);
    const errors = [];

    // 1. Primary: Local OpenAI Whisper CLI (fully offline once model is cached)
    try {
        await execFileAsync('whisper', [
            fullPath,
            '--model', whisperModel,
            '--language', 'en',
            '--fp16', 'False',
            '--output_format', 'txt',
            '--output_dir', outDir
        ], { timeout: timeoutMs });

        if (fs.existsSync(expectedTxt)) {
            const text = fs.readFileSync(expectedTxt, 'utf8').trim();
            try { fs.unlinkSync(expectedTxt); } catch (_) {}
            if (text) {
                return { ok: true, engine: `local_whisper_${whisperModel}`, transcript: text, error: null };
            }
            errors.push('Local Whisper returned empty transcript');
        }
    } catch (err) {
        errors.push(`Whisper CLI failed: ${String(err.message || err).slice(0, 180)}`);
    }

    // 2. Secondary (Windows `.wav`): Built-in offline System.Speech.Recognition
    if (process.platform === 'win32' && path.extname(fullPath).toLowerCase() === '.wav') {
        try {
            const psScript = `
                Add-Type -AssemblyName System.Speech
                $rec = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::GetCultureInfo('en-US'))
                $rec.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))
                $rec.SetInputToWaveFile($args[0])
                $parts = @()
                while ($true) {
                    $r = $rec.Recognize()
                    if ($null -eq $r) { break }
                    if ($r.Text) { $parts += $r.Text }
                }
                $rec.Dispose()
                [Console]::Out.Write(($parts -join ' ').Trim())
            `;
            const { stdout } = await execFileAsync('powershell', [
                '-NoProfile', '-NonInteractive', '-Command', psScript, fullPath
            ], { timeout: Math.min(timeoutMs, 25000) });

            const text = String(stdout || '').trim();
            if (text) {
                return { ok: true, engine: 'windows_system_speech_offline', transcript: text, error: null };
            }
            errors.push('Windows offline speech recognizer detected no speech in audio');
        } catch (err) {
            errors.push(`Windows System.Speech failed: ${String(err.message || err).slice(0, 180)}`);
        }
    }

    return {
        ok: false,
        engine: 'local_stt_unavailable',
        transcript: null,
        error: errors.join(' | ').slice(0, 480) || 'Local audio transcription failed'
    };
}

/**
 * Records an uploaded audio attachment in `emergency_report_audio`.
 */
async function recordAudioAttachment(mysqlDb, reportId, savedFile, sttResult) {
    const [ins] = await mysqlDb.query(
        `INSERT INTO emergency_report_audio (
            report_id, stored_filename, original_filename, mime_type, file_size_bytes,
            sha256_hash, transcript_text, transcription_engine, transcription_status, transcription_error
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            reportId,
            savedFile.storedFilename,
            savedFile.originalFilename,
            savedFile.mimeType,
            savedFile.fileSizeBytes,
            savedFile.sha256Hash,
            sttResult.ok ? sttResult.transcript : null,
            sttResult.engine || null,
            sttResult.ok ? 'Transcribed' : 'Failed',
            sttResult.ok ? null : (sttResult.error || 'Transcription failed')
        ]
    );
    return {
        audioId: ins.insertId,
        storedFilename: savedFile.storedFilename,
        originalFilename: savedFile.originalFilename,
        mimeType: savedFile.mimeType,
        fileSizeBytes: savedFile.fileSizeBytes,
        sha256Hash: savedFile.sha256Hash,
        transcriptionStatus: sttResult.ok ? 'Transcribed' : 'Failed',
        transcriptionEngine: sttResult.engine,
        transcript: sttResult.ok ? sttResult.transcript : null,
        error: sttResult.ok ? null : sttResult.error
    };
}

module.exports = {
    UPLOAD_DIR,
    MAX_AUDIO_BYTES,
    ALLOWED_MIME_TO_EXT,
    saveUploadedAudio,
    transcribeLocalAudioFile,
    recordAudioAttachment
};
