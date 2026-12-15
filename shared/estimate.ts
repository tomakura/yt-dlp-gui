import type { VideoInfo } from './contracts';
import type { FormatOptions, AdvancedOptionsState } from '../src/types/options';
import { clipDuration } from './range.js';

export function estimateSize(currentVideo: VideoInfo | null | undefined, formatOptions: FormatOptions,
  timeRange: AdvancedOptionsState['timeRange']) {
	if (!currentVideo) return undefined;

	const duration = currentVideo.duration || 0;
	const clipped = clipDuration(duration, timeRange);
	if (timeRange?.enabled && !clipped) return undefined;
	const ratio = duration ? clipped / duration : 1;
	const formats = currentVideo.formats || [];

	if (formatOptions.type === 'video') {
		const videoFormats = formats.filter(f => f.vcodec && f.vcodec !== 'none');
		const audioFormats = formats.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));

		if (!videoFormats.length) return currentVideo.filesize && Math.round(currentVideo.filesize * ratio);

		// Find matching video format based on resolution
		let matchingVideoFormat;
		if (formatOptions.videoResolution === 'best') {
			matchingVideoFormat = [...videoFormats].sort((a, b) => (b.height || 0) - (a.height || 0))[0];
		} else {
			const targetHeight = parseInt(formatOptions.videoResolution, 10);
			if (Number.isFinite(targetHeight)) {
				matchingVideoFormat = [...videoFormats].sort((a, b) =>
					Math.abs((a.height || 0) - targetHeight) - Math.abs((b.height || 0) - targetHeight)
				)[0];
			} else {
				matchingVideoFormat = videoFormats[0];
			}
		}

		// Get video size
		let videoSize = matchingVideoFormat?.filesize || matchingVideoFormat?.filesize_approx || 0;

		// If no filesize, estimate from bitrate and duration
		if (!videoSize && duration > 0) {
			if (matchingVideoFormat?.tbr) {
				// tbr is total bitrate in kbps
				videoSize = Math.round((matchingVideoFormat.tbr * 1000 * duration) / 8);
			} else {
				// Fallback based on resolution
				const height = matchingVideoFormat?.height || 0;
				let estimatedBitrate = 0;
				if (height >= 2160) estimatedBitrate = 15000;
				else if (height >= 1440) estimatedBitrate = 8000;
				else if (height >= 1080) estimatedBitrate = 3000;
				else if (height >= 720) estimatedBitrate = 1500;
				else if (height >= 480) estimatedBitrate = 800;
				else if (height >= 360) estimatedBitrate = 500;
				else estimatedBitrate = 300;

				videoSize = Math.round((estimatedBitrate * 1000 * duration) / 8);
			}
		}

		// Get best audio size if video doesn't have audio
		let audioSize = 0;
		const videoHasAudio = matchingVideoFormat?.acodec && matchingVideoFormat.acodec !== 'none';

		if (!videoHasAudio && audioFormats.length > 0) {
			const bestAudio = [...audioFormats].sort((a, b) =>
				(b.filesize || b.filesize_approx || 0) - (a.filesize || a.filesize_approx || 0)
			)[0];
			audioSize = bestAudio?.filesize || bestAudio?.filesize_approx || 0;

			// If no audio filesize, estimate (assume ~128kbps audio)
			if (!audioSize && duration > 0) {
				audioSize = Math.round((128 * 1000 * duration) / 8);
			}
		}

		const totalSize = videoSize + audioSize;
		const size = totalSize || currentVideo.filesize;
		return size && Math.round(size * ratio);
	}

	// For audio, calculate based on duration and bitrate
	if (!duration || duration <= 0) return undefined;

	let bitrateKbps = 320; // default
	const bitrateMatch = formatOptions.audioBitrate?.match(/(\d+)/);
	if (bitrateMatch) {
		bitrateKbps = parseInt(bitrateMatch[1], 10);
	}

	if (formatOptions.audioFormat === 'flac') {
		bitrateKbps = 900; // ~900 kbps average for FLAC
	} else if (formatOptions.audioFormat === 'wav') {
		const bitDepth = parseInt(formatOptions.audioBitDepth || '16', 10);
		const sampleRate = parseInt(formatOptions.audioSampleRate || '48000', 10);
		const bytesPerSecond = (sampleRate * bitDepth * 2) / 8;
		return Math.round(clipped * bytesPerSecond);
	}

	const estimatedBytes = Math.round((bitrateKbps * 1000 * clipped) / 8 * 1.05);
	return estimatedBytes;
}
