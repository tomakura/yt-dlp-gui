import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { DownloadPayload, DownloadResult } from '../shared/contracts';
import { rootCertificates } from 'tls';
import { createInterface } from 'node:readline';
import { audioArgs, convertMatchingAudio, embedWavCover, verifyMedia } from './media.js';
import { parseRange } from '../shared/range.js';

const isWindows = process.platform === 'win32';
export type DownloadJob = { process?: ChildProcess; cancelled: boolean; conversion?: AbortController };

interface Runtime {
  ytDlpInvocation: { command: string; argsPrefix: string[] } | null;
  ffmpegPath: string | null;
  ffprobePath: string | null;
  jsRuntimeArgs: string[];
  env: NodeJS.ProcessEnv;
  userData: string;
  temp: string;
}

export async function runDownload(payload: DownloadPayload, job: DownloadJob,
  progress: (line: string) => void, runtime: Runtime): Promise<DownloadResult> {
  const { ytDlpInvocation, ffmpegPath, ffprobePath, jsRuntimeArgs, env, userData, temp } = runtime;
  const tr = (ja: string, en: string) => payload.language === 'en' ? en : ja;
  const titleMarker = '__YTDLP_GUI_TITLE__:';
  const pathMarker = '__YTDLP_GUI_PATH__:';

  if (!ytDlpInvocation || !ffprobePath || !ffmpegPath) {
    throw new Error(tr('yt-dlp、FFmpeg、ffprobe が必要です。', 'yt-dlp, FFmpeg and ffprobe are required.'));
  }
  if (!isWindows && !ytDlpInvocation.argsPrefix.length) {
    try {
      await fs.promises.access(ytDlpInvocation.command, fs.constants.X_OK);
    } catch {
      await fs.promises.chmod(ytDlpInvocation.command, 0o755);
    }
  }
  const range = parseRange(payload.advancedOptions.timeRange);
  if (!range) throw new Error(tr('切り出し時間が不正です。', 'Invalid time range.'));
  const wavCover = payload.options.type === 'audio' && payload.options.audioFormat === 'wav'
    && payload.advancedOptions.embedThumbnail;
  progress(`🔗 URL: ${payload.url}`);
  progress(`🛠 yt-dlp Path: ${[ytDlpInvocation.command, ...ytDlpInvocation.argsPrefix].join(' ')}`);
  if (jsRuntimeArgs.length >= 2) {
    progress(`🧠 JS Runtime: ${jsRuntimeArgs[1]}`);
  }

  const outputPath = path.join(payload.location, payload.outputTemplate || '%(title)s.%(ext)s');
  progress(`📁 ${outputPath}`);

  const args: string[] = [
    ...ytDlpInvocation.argsPrefix,
    payload.url,
    '-o',
    outputPath,
    '--encoding', 'utf-8',
    '--no-mtime',
    '--no-update',
    '--newline',
    '--color',
    'never',
    '--progress-template',
    'postprocess:[postprocess] %(progress._default_template)s',
    '--print', `before_dl:${titleMarker}%(title)s`,
    '--print', `after_move:${pathMarker}%(autonumber)s:%(filepath)s`,
    '--no-quiet',
  ];

  if (jsRuntimeArgs.length > 0) {
    args.push(...jsRuntimeArgs);
  }

  if (ffmpegPath !== 'ffmpeg') {
    args.push('--ffmpeg-location', path.dirname(ffmpegPath));
  }
  progress(`🧰 ffmpeg Path: ${ffmpegPath}`);

  if (payload.advancedOptions.embedThumbnail && !wavCover) {
    if (payload.options.type === 'audio') args.push('--convert-thumbnails', 'jpg');
    args.push('--embed-thumbnail');
  }
  if (payload.advancedOptions.addMetadata) args.push('--add-metadata');

  // Video-only options
  if (payload.options.type === 'video') {
    if (payload.advancedOptions.embedSubs) args.push('--embed-subs');
    if (payload.advancedOptions.writeAutoSub) args.push('--write-auto-sub');
    if (payload.advancedOptions.splitChapters) args.push('--split-chapters');
  }

  if (payload.advancedOptions.cookiesBrowser !== 'none') {
    args.push('--cookies-from-browser', payload.advancedOptions.cookiesBrowser);
  }

  const videoClip = payload.options.type === 'video' && payload.advancedOptions.timeRange?.enabled;
  if (videoClip) {
    args.push('--download-sections', `*${range.start}-${Number.isFinite(range.end) ? range.end : 'inf'}`, '--force-keyframes-at-cuts');
  }

  if (payload.advancedOptions.playlist === 'single') args.push('--no-playlist');
  if (payload.advancedOptions.playlist === 'all') args.push('--yes-playlist');

  if (payload.options.type === 'audio') {
    args.push(...audioArgs(payload));
    progress(`🎵 ${payload.options.audioFormat.toUpperCase()} · ${payload.options.audioSampleRate || '48000'} Hz`);
  } else {
    progress(`🎬 ${payload.options.videoContainer.toUpperCase()} · ${payload.options.videoResolution}`);
    if (payload.options.videoResolution !== 'best') {
      const height = payload.options.videoResolution.replace('p', '');
      args.push('-f', `bestvideo[height<=${height}]+bestaudio/best`);
    } else {
      args.push('-f', 'bestvideo+bestaudio/best');
    }
    args.push('--merge-output-format', payload.options.videoContainer);

    // Video conversion options
    if (payload.videoConversion?.enabled) {
      progress(`🔄 Video=${payload.videoConversion.videoCodec}, Audio=${payload.videoConversion.audioCodec}`);

      const postArgs: string[] = [];

      if (payload.videoConversion.videoCodec !== 'copy') {
        const codecMap: Record<string, string> = {
          'h264': 'libx264',
          'h265': 'libx265',
          'vp9': 'libvpx-vp9',
          'av1': 'libaom-av1'
        };
        postArgs.push(`-c:v ${codecMap[payload.videoConversion.videoCodec]}`);
        if (payload.videoConversion.videoBitrate) {
          postArgs.push(`-b:v ${payload.videoConversion.videoBitrate}`);
        }
      }

      if (payload.videoConversion.audioCodec !== 'copy') {
        const audioCodecMap: Record<string, string> = {
          'aac': 'aac',
          'mp3': 'libmp3lame',
          'opus': 'libopus'
        };
        postArgs.push(`-c:a ${audioCodecMap[payload.videoConversion.audioCodec]}`);
        if (payload.videoConversion.audioBitrate) {
          postArgs.push(`-b:a ${payload.videoConversion.audioBitrate}`);
        }
      }

      if (postArgs.length > 0) {
        args.push('--recode-video', payload.options.videoContainer);
        const ffmpegOutputArgs = postArgs.join(' ');
        args.push('--postprocessor-args', `Merger+ffmpeg_o:${ffmpegOutputArgs}`);
        args.push('--postprocessor-args', `VideoConvertor+ffmpeg_o:${ffmpegOutputArgs}`);
      }
    }
  }

  if (isWindows && videoClip && !env.SSL_CERT_FILE) {
    env.SSL_CERT_FILE = path.join(userData, 'ffmpeg-ca.pem');
    await fs.promises.writeFile(env.SSL_CERT_FILE, rootCertificates.join('\n'));
  }

  const covers = wavCover ? await fs.promises.mkdtemp(path.join(temp, 'yt-cover-')) : null;
  try {
    if (covers) args.push('--write-thumbnail', '--convert-thumbnails', 'jpg', '-o',
      'thumbnail:' + path.join(covers, '%(autonumber)s.%(ext)s'));
    args.push(...payload.args);
    if (job.cancelled) throw new Error('Cancelled');
    const proc = job.process = spawn(ytDlpInvocation.command, args, { windowsHide: true, env, detached: !isWindows });
    const outputs: { file: string; index: string; title: string; skippedConversion: boolean }[] = [];
    let title = '';
    let skippedConversion = false;
    let existing = false;
    let errorLine = '';
    let tlsError = false;
    const handleLine = (line: string) => {
      if (line.startsWith(titleMarker)) {
        title = line.slice(titleMarker.length);
        skippedConversion = false;
        existing = false;
        return;
      }
      if (/^\[download\].*has already been downloaded/.test(line)) existing = true;
      if (/^\[ExtractAudio\] Not converting audio/.test(line)) skippedConversion = true;
      if (line.startsWith(pathMarker)) {
        if (existing && (skippedConversion || covers)) {
          errorLine = tr('同名のファイルがあるため変更しませんでした。出力名を変更してください。',
            'An existing file was left unchanged. Choose another output name.');
          return;
        }
        const match = /^(\d+):(.+)$/.exec(line.slice(pathMarker.length));
        if (match) outputs.push({ index: match[1], file: match[2], title, skippedConversion });
        return;
      }
      if (/certificate verify failed/i.test(line)) tlsError = true;
      if (/^ERROR:/i.test(line)) errorLine = line;
      progress(line);
    };
    createInterface({ input: proc.stdout }).on('line', handleLine);
    createInterface({ input: proc.stderr }).on('line', handleLine);
    const code = await new Promise<number | null>((resolve, reject) => {
      proc.once('error', reject);
      proc.once('close', resolve);
    });
    job.process = undefined;
    if (job.cancelled) throw new Error('Cancelled');
    if (code !== 0 || errorLine) {
      const cause = tlsError ? tr('配信元のTLS証明書を検証できませんでした。', 'TLS certificate verification failed.') : errorLine;
      throw new Error(cause || tr(`yt-dlp が異常終了しました (コード ${code})`, `yt-dlp exited with code ${code}`));
    }
    if (!outputs.length) throw new Error(tr('出力ファイルがありません。', 'No output file was produced.'));
    let fileSize = 0;
    for (const { file, index, skippedConversion } of outputs) {
      if (job.cancelled) throw new Error('Cancelled');
      if (payload.options.type === 'audio' && skippedConversion) {
        job.conversion = new AbortController();
        await convertMatchingAudio(ffmpegPath, file, payload, job.conversion.signal);
        job.conversion = undefined;
      }
      fileSize = await verifyMedia(ffprobePath, file, payload);
      if (covers) {
        await embedWavCover(file, path.join(covers, index + '.jpg'));
        fileSize = (await fs.promises.stat(file)).size;
      }
    }
    const last = outputs[outputs.length - 1];
    return { status: 'complete', success: true, title: last.title, filename: last.file, fileSize,
      message: tr('ダウンロードが完了しました。', 'Download complete.') };
  } finally {
    if (covers) await fs.promises.rm(covers, { recursive: true, force: true });
  }
}
