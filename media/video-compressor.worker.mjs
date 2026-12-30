/**
 * @file media/video-compressor.worker.mjs
 * @description Dependency-free ISO-BMFF parser/remuxer. Re-encodes H.264 video with WebCodecs and copies AAC audio samples unchanged.
 * @license The MIT License (MIT) - [https://github.com/authchainjs/authchainjs.github.io/blob/master/LICENSE]
 * @copyright Copyright (c) 2026 Lauro Moraes - [https://github.com/subversivo58]
 * @remarks Unsupported MP4 layouts and codecs fail closed.
 */
'use strict';

const te = new TextEncoder();
const td = new TextDecoder();

/**
 * Encode an unsigned 32-bit integer as a big-endian byte array.
 * @param {*} v - v value.
 */
const u32 = (v) => {
    const a = new Uint8Array(4);
    new DataView(a.buffer).setUint32(0, v >>> 0, false);
    return a;
};

/**
 * Encode an unsigned 64-bit integer as a big-endian byte array.
 * @param {*} v - v value.
 */
const u64 = (v) => {
    const a = new Uint8Array(8);
    const view = new DataView(a.buffer);
    const hi = Math.floor(v / 4294967296);
    const lo = v >>> 0;
    view.setUint32(0, hi >>> 0, false);
    view.setUint32(4, lo, false);
    return a;
};

/**
 * Encode an ASCII string as UTF-8 bytes for MP4 box identifiers.
 * @param {*} s - s value.
 */
const ascii = (s) => te.encode(s);

/**
 * Concatenate byte-array segments into one contiguous Uint8Array.
 * @param {...Uint8Array} parts - Byte array slices to concatenate.
 * @returns {Uint8Array} Concatenated byte array.
 */
const cat = (...parts) => {
    const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    return out;
};

/**
 * Normalize an ArrayBuffer or typed-array input to a Uint8Array view.
 * @param {*} buf - buf value.
 */
function toUint8Array(buf) {
    if (!buf) return null;
    if (buf instanceof Uint8Array) return buf;
    if (ArrayBuffer.isView(buf)) {
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    if (buf instanceof ArrayBuffer) {
        return new Uint8Array(buf);
    }
    return new Uint8Array(buf);
}


/**
 * Build an ISO BMFF box with the supplied four-character type and payload parts.
 * @param {string} type - Four-character MP4 box identifier.
 * @param {...Uint8Array} parts - Payload byte segments.
 * @returns {Uint8Array} Encoded MP4 box bytes.
 */
function box(type, ...parts) {
    const body = cat(...parts);
    return cat(u32(body.length + 8), ascii(type), body);
}

/**
 * Build an ISO BMFF full box including its version and flags header.
 * @param {string} type - Four-character MP4 box identifier.
 * @param {number} version - Box format version byte.
 * @param {number} flags - 24-bit box flags integer.
 * @param {...Uint8Array} parts - Payload byte segments.
 * @returns {Uint8Array} Encoded MP4 full-box bytes.
 */
function fullBox(type, version, flags, ...parts) {
    const vf = new Uint8Array([
        version & 0xff,
        (flags >> 16) & 0xff,
        (flags >> 8) & 0xff,
        flags & 0xff
    ]);
    return box(type, vf, ...parts);
}

/**
 * Parse the sequence of ISO BMFF boxes within the specified byte range.
 * @param {*} b - b value.
 * @param {*} start - start value.
 * @param {*} end - end value.
 */
function readBoxes(b, start = 0, end = b.length) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = [];
    let p = start;
    while (p + 8 <= end) {
        let n = v.getUint32(p, false);
        let h = 8;
        if (n === 1) {
            if (p + 16 > end) break;
            const hi = v.getUint32(p + 8, false);
            const lo = v.getUint32(p + 12, false);
            n = hi * 4294967296 + lo;
            h = 16;
        } else if (n === 0) {
            n = end - p;
        }
        if (n < h || p + n > end) break;
        out.push({
            type: td.decode(b.subarray(p + 4, p + 8)),
            start: p,
            size: n,
            header: h,
            data: p + h,
            end: p + n,
            bytes: b.subarray(p, p + n)
        });
        p += n;
    }
    return out;
}

/**
 * Find a child box of the requested type within a parsed parent box.
 * @param {*} b - b value.
 * @param {*} parent - parent value.
 * @param {*} type - type value.
 */
function child(b, parent, type) {
    if (!parent) return null;
    return readBoxes(b, parent.data, parent.end).find((x) => x.type === type) || null;
}

/**
 * Read the media-time offset from a track edit-list box when present.
 * @param {*} b - b value.
 * @param {*} edts - edts value.
 */
function parseElstMediaTime(b, edts) {
    const elst = child(b, edts, 'elst');
    if (!elst || elst.data + 8 > elst.end) return null;
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const version = b[elst.data];
    const entryCount = v.getUint32(elst.data + 4, false);
    if (entryCount !== 1) return null;
    if (version === 0) {
        if (elst.data + 20 > elst.end) return null;
        const segmentDuration = v.getUint32(elst.data + 8, false);
        const mediaTime = v.getInt32(elst.data + 12, false);
        return {
            segmentDuration,
            mediaTime,
            rateInt: v.getInt16(elst.data + 16, false),
            rateFrac: v.getInt16(elst.data + 18, false)
        };
    }
    if (version === 1) {
        if (elst.data + 28 > elst.end) return null;
        const segHi = v.getUint32(elst.data + 8, false);
        const segLo = v.getUint32(elst.data + 12, false);
        const mtHi = v.getInt32(elst.data + 16, false);
        const mtLo = v.getUint32(elst.data + 20, false);
        return {
            segmentDuration: segHi * 4294967296 + segLo,
            mediaTime: mtHi * 4294967296 + mtLo,
            rateInt: v.getInt16(elst.data + 24, false),
            rateFrac: v.getInt16(elst.data + 26, false)
        };
    }
    return null;
}

/**
 * Build an edit-list box that preserves the source video's presentation timing after transcoding.
 * @param {*} srcElst - srcElst value.
 * @param {*} srcFirstPtsTicks - srcFirstPtsTicks value.
 * @param {*} outShiftTicks - outShiftTicks value.
 * @param {*} totalDurationTrackTicks - totalDurationTrackTicks value.
 * @param {*} videoTimescale - videoTimescale value.
 * @param {*} movieTimescale - movieTimescale value.
 */
function buildVideoEdts(srcElst, srcFirstPtsTicks, outShiftTicks, totalDurationTrackTicks, videoTimescale, movieTimescale) {
    const movieDur = Math.max(1, Math.round(totalDurationTrackTicks * movieTimescale / videoTimescale));
    if (!srcElst) {
        if (outShiftTicks <= 0) return null;
        const mtBytes = new Uint8Array(4);
        new DataView(mtBytes.buffer).setInt32(0, outShiftTicks, false);
        return box('edts', fullBox('elst', 0, 0, u32(1), u32(movieDur), mtBytes, u32(0x00010000)));
    }

    if (srcElst.mediaTime < 0) {
        return box('edts', fullBox('elst', 0, 0, u32(1), u32(movieDur), u32(0), u32(0x00010000)));
    }

    const extraOffsetTicks = Math.max(0, srcElst.mediaTime - srcFirstPtsTicks);
    const nextMediaTime = Math.max(0, outShiftTicks + extraOffsetTicks);
    if (nextMediaTime === 0 && extraOffsetTicks === 0 && outShiftTicks === 0) {
        return null;
    }

    const useV1 = movieDur > 0xffffffff || nextMediaTime > 0x7fffffff;
    if (useV1) {
        const mtBytes = u64(nextMediaTime);
        const rate = new Uint8Array(4);
        const rv = new DataView(rate.buffer);
        rv.setInt16(0, srcElst.rateInt || 1, false);
        rv.setInt16(2, srcElst.rateFrac || 0, false);
        return box('edts', fullBox('elst', 1, 0, u32(1), u64(movieDur), mtBytes, rate));
    }

    const mtBytes = new Uint8Array(4);
    new DataView(mtBytes.buffer).setInt32(0, nextMediaTime, false);
    const rate = new Uint8Array(4);
    const rv = new DataView(rate.buffer);
    rv.setInt16(0, srcElst.rateInt || 1, false);
    rv.setInt16(2, srcElst.rateFrac || 0, false);
    return box('edts', fullBox('elst', 0, 0, u32(1), u32(movieDur), mtBytes, rate));
}

/**
 * Parse the timing, sample descriptions, and sample tables for an MP4 track.
 * @param {*} b - b value.
 * @param {*} trak - trak value.
 */
function parseTrack(b, trak) {
    const tkhd = child(b, trak, 'tkhd');
    const mdia = child(b, trak, 'mdia');
    const mdhd = child(b, mdia, 'mdhd');
    const hdlr = child(b, mdia, 'hdlr');
    const minf = child(b, mdia, 'minf');
    const stbl = child(b, minf, 'stbl');
    if (!tkhd || !mdhd || !hdlr || !stbl) throw Error('MP4 track tables missing');

    const stsd = child(b, stbl, 'stsd');
    const stts = child(b, stbl, 'stts');
    const stsc = child(b, stbl, 'stsc');
    const stsz = child(b, stbl, 'stsz');
    const stco = child(b, stbl, 'stco') || child(b, stbl, 'co64');
    const ctts = child(b, stbl, 'ctts');
    const stss = child(b, stbl, 'stss');
    if (!stsd || !stts || !stsc || !stsz || !stco) throw Error('Unsupported MP4 sample tables');

    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    if (hdlr.data + 12 > hdlr.end) throw Error('Invalid hdlr box');
    const handler = td.decode(b.subarray(hdlr.data + 8, hdlr.data + 12));
    const timescaleOffset = mdhd.data + (b[mdhd.data] === 1 ? 20 : 12);
    if (timescaleOffset + 4 > mdhd.end) throw Error('Invalid mdhd box');
    const timescale = v.getUint32(timescaleOffset, false);
    if (!timescale) throw Error('Invalid MP4 timescale');

    if (stsd.data + 8 > stsd.end) throw Error('Invalid stsd box');
    const sdCount = v.getUint32(stsd.data + 4, false);
    const entry = readBoxes(b, stsd.data + 8, stsd.end)[0];
    if (sdCount !== 1 || !entry) throw Error('Multiple MP4 sample descriptions unsupported');

    if (stsz.data + 12 > stsz.end) throw Error('Invalid stsz box');
    const constant = v.getUint32(stsz.data + 4, false);
    const count = v.getUint32(stsz.data + 8, false);
    let sizes = [];
    if (constant) {
        sizes = Array(count).fill(constant);
    } else {
        let p = stsz.data + 12;
        if (p + count * 4 > stsz.end) throw Error('Truncated stsz table');
        for (let i = 0; i < count; i++, p += 4) {
            sizes.push(v.getUint32(p, false));
        }
    }

    if (stts.data + 8 > stts.end) throw Error('Invalid stts box');
    const durations = [];
    {
        let p = stts.data + 8;
        const n = v.getUint32(stts.data + 4, false);
        if (p + n * 8 > stts.end) throw Error('Truncated stts table');
        for (let i = 0; i < n; i++) {
            const c = v.getUint32(p, false);
            const d = v.getUint32(p + 4, false);
            p += 8;
            for (let j = 0; j < c && durations.length < sizes.length; j++) {
                durations.push(d);
            }
        }
    }

    if (stco.data + 8 > stco.end) throw Error('Invalid stco/co64 box');
    const offsets = [];
    {
        let p = stco.data + 8;
        const n = v.getUint32(stco.data + 4, false);
        const step = stco.type === 'co64' ? 8 : 4;
        if (p + n * step > stco.end) throw Error('Truncated stco/co64 table');
        for (let i = 0; i < n; i++) {
            offsets.push(
                stco.type === 'co64'
                    ? v.getUint32(p, false) * 4294967296 + v.getUint32(p + 4, false)
                    : v.getUint32(p, false)
            );
            p += step;
        }
    }

    if (stsc.data + 8 > stsc.end) throw Error('Invalid stsc box');
    const map = [];
    {
        let p = stsc.data + 8;
        const n = v.getUint32(stsc.data + 4, false);
        if (p + n * 12 > stsc.end) throw Error('Truncated stsc table');
        for (let i = 0; i < n; i++) {
            map.push({
                first: v.getUint32(p, false),
                per: v.getUint32(p + 4, false),
                desc: v.getUint32(p + 8, false)
            });
            p += 12;
        }
    }

    const samples = [];
    let si = 0;
    for (let ci = 0; ci < offsets.length && si < sizes.length; ci++) {
        let m = map[0];
        for (const x of map) {
            if (x.first <= ci + 1) m = x;
            else break;
        }
        if (!m) break;
        let off = offsets[ci];
        for (let j = 0; j < m.per && si < sizes.length; j++, si++) {
            samples.push({
                offset: off,
                size: sizes[si],
                duration: durations[si] || 1,
                sync: true,
                cto: 0
            });
            off += sizes[si];
        }
    }
    if (samples.length !== sizes.length) throw Error('Invalid MP4 chunk map');

    if (stss && stss.data + 8 <= stss.end) {
        const sync = new Set();
        let p = stss.data + 8;
        const n = v.getUint32(stss.data + 4, false);
        if (p + n * 4 <= stss.end) {
            for (let i = 0; i < n; i++, p += 4) {
                sync.add(v.getUint32(p, false) - 1);
            }
            samples.forEach((s, i) => {
                s.sync = sync.has(i);
            });
        }
    }

    if (ctts && ctts.data + 8 <= ctts.end) {
        let p = ctts.data + 8;
        let k = 0;
        const n = v.getUint32(ctts.data + 4, false);
        const cttsVer = b[ctts.data];
        if (p + n * 8 <= ctts.end) {
            for (let i = 0; i < n; i++) {
                const c = v.getUint32(p, false);
                const raw = v.getUint32(p + 4, false);
                const off = cttsVer === 1 ? (raw | 0) : raw;
                p += 8;
                for (let j = 0; j < c && k < samples.length; j++, k++) {
                    samples[k].cto = off;
                }
            }
        }
    }

    let codec = '';
    let config = null;
    let width = 0;
    let height = 0;
    if (handler === 'vide') {
        codec = td.decode(b.subarray(entry.start + 4, entry.start + 8));
        if (codec !== 'avc1' && codec !== 'avc3') throw Error('Only AVC/H.264 MP4 video is supported');
        if (entry.data + 78 > entry.end) throw Error('Invalid video sample entry');
        const avc = readBoxes(b, entry.data + 78, entry.end).find((x) => x.type === 'avcC');
        if (!avc || avc.end - avc.data < 4) throw Error('H.264 decoder configuration missing');
        config = b.slice(avc.data, avc.end);
        width = v.getUint16(entry.data + 24, false);
        height = v.getUint16(entry.data + 26, false);
    } else if (handler === 'soun') {
        codec = td.decode(b.subarray(entry.start + 4, entry.start + 8));
        if (codec !== 'mp4a') throw Error('Only AAC audio passthrough is supported');
    } else {
        throw Error('Unsupported MP4 track type');
    }

    const edts = child(b, trak, 'edts');
    const matrixStart = tkhd.data + (b[tkhd.data] === 1 ? 52 : 40);
    const rotated =
        matrixStart + 16 <= tkhd.end &&
        Math.abs(v.getInt32(matrixStart + 4, false)) > 32768 &&
        Math.abs(v.getInt32(matrixStart + 12, false)) > 32768;

    return {
        handler,
        codec,
        timescale,
        samples,
        entry: b.slice(entry.start, entry.end),
        tkhd: b.slice(tkhd.start, tkhd.end),
        mdhd: b.slice(mdhd.start, mdhd.end),
        hdlr: b.slice(hdlr.start, hdlr.end),
        edts: edts ? b.slice(edts.start, edts.end) : null,
        elst: edts ? parseElstMediaTime(b, edts) : null,
        width,
        height,
        rotated,
        config
    };
}

/**
 * Rebuild the sample-table boxes for an output MP4 track.
 * @param {*} track - track value.
 * @param {*} samples - samples value.
 * @param {*} offsets - offsets value.
 * @param {*} description - description value.
 */
function makeTable(track, samples, offsets, description) {
    const stsd = fullBox('stsd', 0, 0, u32(1), description);
    const runs = [];
    for (const s of samples) {
        const last = runs[runs.length - 1];
        if (last && last.value === s.duration) last.count++;
        else runs.push({ count: 1, value: s.duration });
    }
    const stts = fullBox('stts', 0, 0, u32(runs.length), ...runs.map((x) => cat(u32(x.count), u32(x.value))));

    const hasCto = samples.some((x) => x.cto !== 0);
    let ctts = new Uint8Array(0);
    if (hasCto) {
        const cr = [];
        for (const s of samples) {
            const val = s.cto || 0;
            const last = cr[cr.length - 1];
            if (last && last.value === val) last.count++;
            else cr.push({ count: 1, value: val });
        }
        const cttsVersion = samples.some((x) => (x.cto || 0) < 0) ? 1 : 0;
        ctts = fullBox(
            'ctts',
            cttsVersion,
            0,
            u32(cr.length),
            ...cr.map((x) => cat(u32(x.count), u32(cttsVersion === 1 ? (x.value >>> 0) : x.value)))
        );
    }

    const stsc = fullBox('stsc', 0, 0, u32(samples.length ? 1 : 0), ...(samples.length ? [cat(u32(1), u32(1), u32(1))] : []));
    const stsz = fullBox(
        'stsz',
        0,
        0,
        u32(0),
        u32(samples.length),
        ...samples.map((x) => u32(x.data instanceof Blob ? x.data.size : x.data.byteLength))
    );
    const useCo64 = offsets.some((o) => o > 0xffffffff);
    const stco = useCo64
        ? fullBox('co64', 0, 0, u32(offsets.length), ...offsets.map(u64))
        : fullBox('stco', 0, 0, u32(offsets.length), ...offsets.map(u32));

    const syncIndexes = [];
    if (track.handler === 'vide') {
        for (let i = 0; i < samples.length; i++) {
            if (samples[i].sync) syncIndexes.push(u32(i + 1));
        }
    }
    const stss = track.handler === 'vide' && syncIndexes.length > 0
        ? fullBox('stss', 0, 0, u32(syncIndexes.length), ...syncIndexes)
        : new Uint8Array(0);

    return box('stbl', stsd, stts, ...(hasCto ? [ctts] : []), stsc, stsz, stco, ...(stss.length ? [stss] : []));
}

/**
 * Update a versioned full-box duration field using the appropriate byte offset.
 * @param {*} boxBytes - boxBytes value.
 * @param {*} durationOffsetV0 - durationOffsetV0 value.
 * @param {*} durationOffsetV1 - durationOffsetV1 value.
 * @param {*} duration - duration value.
 */
function setFullBoxDuration(boxBytes, durationOffsetV0, durationOffsetV1, duration) {
    const out = boxBytes.slice();
    if (out.length < 12) return out;
    const version = out[8];
    const v = new DataView(out.buffer, out.byteOffset, out.byteLength);
    if (version === 0 && out.length >= durationOffsetV0 + 4) {
        v.setUint32(durationOffsetV0, Math.min(0xffffffff, Math.max(0, Math.round(duration))) >>> 0, false);
    } else if (version === 1 && out.length >= durationOffsetV1 + 8) {
        const val = Math.max(0, Math.round(duration));
        const hi = Math.floor(val / 4294967296);
        const lo = val >>> 0;
        v.setUint32(durationOffsetV1, hi >>> 0, false);
        v.setUint32(durationOffsetV1 + 4, lo, false);
    }
    return out;
}

/**
 * Build an AVC1 sample entry using the source metadata and output encoder configuration.
 * @param {*} sourceEntry - sourceEntry value.
 * @param {*} encoderConfig - encoderConfig value.
 * @param {*} outW - outW value.
 * @param {*} outH - outH value.
 */
function buildAvc1SampleEntry(sourceEntry, encoderConfig, outW, outH) {
    const srcView = new DataView(sourceEntry.buffer, sourceEntry.byteOffset, sourceEntry.byteLength);
    const dataRefIndex = sourceEntry.length >= 16 ? (srcView.getUint16(14, false) || 1) : 1;

    const header = new Uint8Array(78);
    const hv = new DataView(header.buffer);
    hv.setUint16(6, dataRefIndex, false);
    hv.setUint16(24, outW, false);
    hv.setUint16(26, outH, false);
    hv.setUint32(28, 0x00480000, false);
    hv.setUint32(32, 0x00480000, false);
    hv.setUint16(40, 1, false);
    hv.setUint16(74, 0x0018, false);
    hv.setInt16(76, -1, false);

    const entryBoxes = readBoxes(sourceEntry, 86, sourceEntry.length);
    const pasp = entryBoxes.find((x) => x.type === 'pasp' && x.size === 16);
    const children = [box('avcC', encoderConfig)];
    if (pasp) children.push(pasp.bytes);

    return box('avc1', header, ...children);
}

/**
 * Construct an output MP4 track box with the supplied encoded samples and timing metadata.
 * @param {*} track - track value.
 * @param {*} samples - samples value.
 * @param {*} offsets - offsets value.
 * @param {*} entry - entry value.
 * @param {*} width - width value.
 * @param {*} height - height value.
 * @param {*} customEdts - customEdts value.
 * @param {*} movieTimescale - movieTimescale value.
 */
function makeTrack(track, samples, offsets, entry, width, height, customEdts, movieTimescale) {
    const trackDurationTicks = samples.reduce((n, s) => n + s.duration, 0);
    const movieDurationTicks = movieTimescale
        ? Math.max(1, Math.round((trackDurationTicks * movieTimescale) / track.timescale))
        : null;
    const tk = movieDurationTicks !== null
        ? setFullBoxDuration(track.tkhd, 28, 36, movieDurationTicks)
        : track.tkhd.slice();
    if (track.handler === 'vide' && tk.length >= 8) {
        const v = new DataView(tk.buffer, tk.byteOffset, tk.byteLength);
        v.setUint32(tk.length - 8, width * 65536, false);
        v.setUint32(tk.length - 4, height * 65536, false);
    }
    const md = setFullBoxDuration(track.mdhd, 24, 32, trackDurationTicks);
    const edtsBox = customEdts !== undefined ? customEdts : track.edts;
    const vm = track.handler === 'vide'
        ? box('vmhd', new Uint8Array([0, 0, 0, 1]), new Uint8Array(8))
        : box('smhd', new Uint8Array(4), new Uint8Array(4));
    const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
    return box(
        'trak',
        tk,
        ...(edtsBox ? [edtsBox] : []),
        box('mdia', md, track.hdlr, box('minf', vm, dinf, makeTable(track, samples, offsets, entry)))
    );
}

/**
 * Generate ordered AVC codec configuration candidates for the requested output dimensions and frame rate.
 * @param {*} outW - outW value.
 * @param {*} outH - outH value.
 * @param {*} fps - fps value.
 */
function selectCodecCandidates(outW, outH, fps) {
    const mbs = Math.ceil(outW / 16) * Math.ceil(outH / 16);
    const mbps = mbs * fps;
    const levels = [];
    if (mbs <= 3600 && mbps <= 108000) levels.push('1f');
    if (mbs <= 5120 && mbps <= 216000) levels.push('20');
    if (mbs <= 8192 && mbps <= 245760) levels.push('28');
    if (mbs <= 8704 && mbps <= 522240) levels.push('2a');
    if (!levels.includes('28')) levels.push('28');
    if (!levels.includes('2a')) levels.push('2a');
    levels.push('32');

    const profiles = ['4200', '4d00', '6400'];
    const candidates = [];
    for (const lvl of levels) {
        for (const prof of profiles) {
            candidates.push(`avc1.${prof}${lvl}`);
        }
    }
    return candidates;
}

/**
 * Wait for an encoder or decoder queue to fall below its configured backpressure threshold.
 * @param {*} codec - codec value.
 * @param {*} prop - prop value.
 * @param {*} maxDepth - maxDepth value.
 * @param {*} getErr - getErr value.
 */
function waitForCodecQueue(codec, prop, maxDepth, getErr) {
    const err = getErr();
    if (err) return Promise.reject(err);
    if (codec[prop] <= maxDepth) return Promise.resolve();
    return new Promise((resolve, reject) => {
        let settled = false;
        let timer = null;
        /**
         * Remove the dequeue listener and clear the codec queue waiter's pending state.
         * @returns {void}
         */
        const cleanup = () => {
            if (timer) {
                clearInterval(timer);
                timer = null;
            }
            if (typeof codec.removeEventListener === 'function') {
                codec.removeEventListener('dequeue', onDequeue);
            }
        };
        /**
         * Resolve the codec queue wait when the queued work drops below the configured threshold.
         * @returns {void}
         */
        const onDequeue = () => {
            if (settled) return;
            const currentErr = getErr();
            if (currentErr) {
                settled = true;
                cleanup();
                reject(currentErr);
                return;
            }
            if (codec[prop] <= maxDepth) {
                settled = true;
                cleanup();
                resolve();
            }
        };
        if (typeof codec.addEventListener === 'function') {
            codec.addEventListener('dequeue', onDequeue);
        }
        timer = setInterval(onDequeue, 12);
    });
}

/**
 * Transcode a video file to the requested target height and report processing progress.
 * @param {*} file - file value.
 * @param {*} targetHeight - targetHeight value.
 * @param {*} progress - progress value.
 */
async function processVideo(file, targetHeight, progress) {
    if (typeof VideoDecoder === 'undefined' || typeof VideoEncoder === 'undefined') {
        throw Error('WebCodecs unavailable');
    }
    if (typeof OffscreenCanvas === 'undefined') {
        throw Error('OffscreenCanvas unavailable');
    }
    if (!(file instanceof Blob)) throw Error('Video file missing');

    let offset = 0;
    let ftypBytes = null;
    let moovBytes = null;
    let foundMdat = false;
    while (offset + 8 <= file.size) {
        const head = new Uint8Array(await file.slice(offset, offset + 16).arrayBuffer());
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        let size = view.getUint32(0, false);
        let header = 8;
        if (size === 1) {
            if (head.length < 16) throw Error('Invalid MP4 extended box header');
            size = view.getUint32(8, false) * 4294967296 + view.getUint32(12, false);
            header = 16;
        } else if (size === 0) {
            size = file.size - offset;
        }
        if (size < header || offset + size > file.size) throw Error('Invalid MP4 box size');
        const type = td.decode(head.subarray(4, 8));
        if (type === 'ftyp') {
            ftypBytes = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
        } else if (type === 'moov') {
            moovBytes = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
        } else if (type === 'mdat') {
            foundMdat = true;
        }
        offset += size;
    }

    if (!ftypBytes || !moovBytes || !foundMdat) {
        throw Error('Only non-fragmented MP4 files are supported');
    }

    const b = moovBytes;
    const moov = readBoxes(b).find((x) => x.type === 'moov');
    const mvhd = child(b, moov, 'mvhd');
    if (!mvhd || mvhd.data + (b[mvhd.data] === 1 ? 24 : 16) > mvhd.end) {
        throw Error('Movie header missing');
    }
    const mvhdView = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const movieTimescale = mvhdView.getUint32(mvhd.data + (b[mvhd.data] === 1 ? 20 : 12), false) || 1000;

    const traks = readBoxes(b, moov.data, moov.end)
        .filter((x) => x.type === 'trak')
        .map((x) => parseTrack(b, x));
    const video = traks.find((x) => x.handler === 'vide');
    const audio = traks.filter((x) => x.handler === 'soun');
    if (!video || !video.samples.length) throw Error('Video track missing');
    if (!audio.every((x) => x.codec === 'mp4a')) throw Error('Unsupported audio codec');

    const avcBytes = video.config;
    const profile = avcBytes[1].toString(16).padStart(2, '0');
    const compat = avcBytes[2].toString(16).padStart(2, '0');
    const level = avcBytes[3].toString(16).padStart(2, '0');
    const decoderConfig = {
        codec: `avc1.${profile}${compat}${level}`,
        codedWidth: video.width,
        codedHeight: video.height,
        description: avcBytes
    };
    const decoderSupport = VideoDecoder.isConfigSupported
        ? await VideoDecoder.isConfigSupported(decoderConfig)
        : { supported: false, reason: 'isConfigSupported unavailable' };
    if (!decoderSupport.supported) throw Error('H.264 decoder configuration unsupported');

    const displayHeight = video.rotated ? video.width : video.height;
    const scale = Math.min(1, targetHeight / displayHeight);
    const outW = Math.max(2, Math.round((video.width * scale) / 2) * 2);
    const outH = Math.max(2, Math.round((video.height * scale) / 2) * 2);

    const sourceDurationTicks = video.samples.reduce((n, x) => n + x.duration, 0);
    const sourceFps = Math.max(1, Math.min(120, video.samples.length / (sourceDurationTicks / video.timescale)));
    const keyInterval = Math.max(30, Math.round(sourceFps * 2));

    const output = [];
    let encoderConfig = null;
    let codecError = null;
    let encodedInputCount = 0;

    const encoder = new VideoEncoder({
        output: (chunk, meta) => {
            if (meta && meta.decoderConfig && meta.decoderConfig.description) {
                const normalized = toUint8Array(meta.decoderConfig.description);
                if (normalized && normalized.byteLength >= 4) {
                    encoderConfig = normalized;
                }
            }
            const data = new Uint8Array(chunk.byteLength);
            chunk.copyTo(data);
            output.push({
                data,
                timestamp: chunk.timestamp,
                duration: chunk.duration || Math.round(1e6 / sourceFps),
                type: chunk.type,
                sync: chunk.type === 'key'
            });
        },
        error: (e) => {
            codecError = codecError || e || Error('Video encoding error');
        }
    });

    const codecCandidates = selectCodecCandidates(outW, outH, sourceFps);
    let chosen = null;
    const targetBitrate = Math.max(350000, Math.round(outW * outH * Math.max(1, sourceFps / 30) * 1.1));
    for (const codec of codecCandidates) {
        const cfg = {
            codec,
            width: outW,
            height: outH,
            bitrate: targetBitrate,
            framerate: sourceFps,
            avc: { format: 'avc' }
        };
        try {
            const support = await VideoEncoder.isConfigSupported(cfg);
            if (support.supported) {
                chosen = support.config || cfg;
                break;
            }
        } catch (error) {
        }
    }
    if (!chosen) throw Error('H.264 encoder configuration unsupported');
    encoder.configure(chosen);

    const canvas = new OffscreenCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw Error('OffscreenCanvas 2D context unavailable');

    const decoder = new VideoDecoder({
        output: (frame) => {
            try {
                if (codecError) return;
                ctx.drawImage(frame, 0, 0, outW, outH);
                const scaled = new VideoFrame(canvas, {
                    timestamp: frame.timestamp,
                    duration: frame.duration || Math.round(1e6 / sourceFps)
                });
                try {
                    const isKey = encodedInputCount === 0 || encodedInputCount % keyInterval === 0;
                    encodedInputCount++;
                    encoder.encode(scaled, { keyFrame: isKey });
                } finally {
                    scaled.close();
                }
            } catch (err) {
                codecError = codecError || err;
            } finally {
                frame.close();
            }
        },
        error: (e) => {
            codecError = codecError || e || Error('Video decoding error');
        }
    });
    decoder.configure(decoderConfig);

    try {
        let dtsTicks = 0;
        let srcMinPtsTicks = Infinity;
        for (let i = 0; i < video.samples.length; i++) {
            if (codecError) throw codecError;
            await waitForCodecQueue(decoder, 'decodeQueueSize', 16, () => codecError);
            await waitForCodecQueue(encoder, 'encodeQueueSize', 16, () => codecError);

            const s = video.samples[i];
            const data = new Uint8Array(await file.slice(s.offset, s.offset + s.size).arrayBuffer());
            const durationUs = Math.max(1, Math.round((s.duration * 1e6) / video.timescale));
            const ptsTicks = dtsTicks + (s.cto || 0);
            if (ptsTicks < srcMinPtsTicks) srcMinPtsTicks = ptsTicks;
            const presentationTs = Math.round((ptsTicks * 1e6) / video.timescale);
            decoder.decode(
                new EncodedVideoChunk({
                    type: s.sync ? 'key' : 'delta',
                    timestamp: presentationTs,
                    duration: durationUs,
                    data
                })
            );
            dtsTicks += s.duration;
            if (i % 20 === 0) progress(Math.round((i / video.samples.length) * 55));
        }

        await decoder.flush();
        if (codecError) throw codecError;
        await encoder.flush();
        if (codecError) throw codecError;
        if (!encoderConfig || !output.length) throw Error('Video encoding produced no output');
        progress(65);

        // Keep encoder emission (decoding/DTS) order so B-frames, if any, stay valid.
        const sortedByPts = output.slice().sort((a, b) => a.timestamp - b.timestamp);
        const firstPtsUs = sortedByPts[0].timestamp;
        const sortedPtsTicks = sortedByPts.map((x) =>
            Math.round(((x.timestamp - firstPtsUs) * video.timescale) / 1e6)
        );
        const frameTiming = new Map();
        for (let i = 0; i < sortedByPts.length; i++) {
            const sample = sortedByPts[i];
            let durationTicks;
            if (i + 1 < sortedPtsTicks.length) {
                durationTicks = Math.max(1, sortedPtsTicks[i + 1] - sortedPtsTicks[i]);
            } else {
                const lastDurUs = sample.duration || Math.round(1e6 / sourceFps);
                durationTicks = Math.max(1, Math.round((lastDurUs * video.timescale) / 1e6));
            }
            frameTiming.set(sample, {
                ptsRelTicks: sortedPtsTicks[i],
                durationTicks
            });
        }

        let runningDtsTicks = 0;
        const dtsTicksAt = [];
        const sampleDurations = [];
        for (let i = 0; i < output.length; i++) {
            const timing = frameTiming.get(output[i]);
            dtsTicksAt.push(runningDtsTicks);
            sampleDurations.push(timing.durationTicks);
            runningDtsTicks += timing.durationTicks;
        }

        const rawCtoTicks = output.map((x, i) => frameTiming.get(x).ptsRelTicks - dtsTicksAt[i]);
        const minCtoTicks = Math.min(0, ...rawCtoTicks);
        const shiftTicks = minCtoTicks < 0 ? -minCtoTicks : 0;

        const outVideo = output.map((x, i) => ({
            data: x.data,
            duration: sampleDurations[i],
            sync: x.sync,
            cto: rawCtoTicks[i] + shiftTicks
        }));

        const srcFirstPtsTicks = Number.isFinite(srcMinPtsTicks) ? Math.max(0, srcMinPtsTicks) : 0;
        const videoEdts = buildVideoEdts(
            video.elst,
            srcFirstPtsTicks,
            shiftTicks,
            runningDtsTicks,
            video.timescale,
            movieTimescale
        );

        const entryBoxes = readBoxes(video.entry, 86, video.entry.length);
        const oldAvc = entryBoxes.find((x) => x.type === 'avcC');
        if (!oldAvc) throw Error('AVC sample entry invalid');
        const replacement = buildAvc1SampleEntry(video.entry, encoderConfig, outW, outH);

        const tracks = [{ track: video, samples: outVideo, entry: replacement, width: outW, height: outH, edts: videoEdts }];
        for (const a of audio) {
            const samples = a.samples.map((s) => ({
                data: file.slice(s.offset, s.offset + s.size),
                duration: s.duration,
                sync: true,
                cto: s.cto || 0
            }));
            tracks.push({ track: a, samples, entry: a.entry, width: 0, height: 0, edts: a.edts });
        }
        progress(75);

        const maxMovieDuration = tracks.reduce((maxDur, t) => {
            const trackDur = t.samples.reduce((n, s) => n + s.duration, 0);
            const inMovieScale = Math.round((trackDur * movieTimescale) / t.track.timescale);
            return Math.max(maxDur, inMovieScale);
        }, 1);
        const mvhdOut = setFullBoxDuration(mvhd.bytes, 24, 32, maxMovieDuration);

        const ftyp = ftypBytes;
        const placeholderTracks = [];
        for (const t of tracks) {
            const zeros = t.samples.map(() => 0);
            placeholderTracks.push(makeTrack(t.track, t.samples, zeros, t.entry, t.width, t.height, t.edts, movieTimescale));
        }
        const moovPlaceholder = box('moov', mvhdOut, ...placeholderTracks);
        let cursor = ftyp.length + moovPlaceholder.length + 8;

        const payload = [];
        for (const t of tracks) {
            for (const s of t.samples) {
                s._offset = cursor;
                payload.push(s.data);
                cursor += s.data instanceof Blob ? s.data.size : s.data.byteLength;
            }
        }

        const builtTracks = [];
        for (const t of tracks) {
            const os = t.samples.map((s) => s._offset);
            builtTracks.push(makeTrack(t.track, t.samples, os, t.entry, t.width, t.height, t.edts, movieTimescale));
        }
        let moovOut = box('moov', mvhdOut, ...builtTracks);

        // If switching from stco to co64 changed moov size, recompute sample offsets once
        if (moovOut.length !== moovPlaceholder.length) {
            cursor = ftyp.length + moovOut.length + 8;
            for (const t of tracks) {
                for (const s of t.samples) {
                    s._offset = cursor;
                    cursor += s.data instanceof Blob ? s.data.size : s.data.byteLength;
                }
            }
            const rebuiltTracks = tracks.map((t) =>
                makeTrack(t.track, t.samples, t.samples.map((s) => s._offset), t.entry, t.width, t.height, t.edts, movieTimescale)
            );
            moovOut = box('moov', mvhdOut, ...rebuiltTracks);
        }

        const payloadSize = payload.reduce((n, x) => n + (x instanceof Blob ? x.size : x.byteLength), 0);
        const mdatHeader = cat(u32(payloadSize + 8), ascii('mdat'));
        const out = new Blob([ftyp, moovOut, mdatHeader, ...payload], { type: 'video/mp4' });
        progress(100);
        return out;
    } finally {
        try {
            if (decoder.state !== 'closed') decoder.close();
        } catch (_) {}
        try {
            if (encoder.state !== 'closed') encoder.close();
        } catch (_) {}
    }
}

self.addEventListener('message', async (e) => {
    const { id, file, targetHeight } = e.data || {};
    try {
        const result = await processVideo(file, targetHeight, (p) => self.postMessage({ id, progress: p }));
        self.postMessage({ id, ok: true, blob: result });
    } catch (err) {
        self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
    }
});
