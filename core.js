/* Pure-JS Single-Plan DVH & RTPLAN Extractor Core
 * Zero external dependencies; matches extract_dx_vx.py calculations identically.
 * Works in both browsers (window.DVHCore) and Node.js (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.DVHCore = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SKIP_DIRS = new Set(['__pycache__', '.git', '.venv', 'venv', '.idea', '.vscode']);
  const NON_DICOM_EXTS = new Set([
    '.txt', '.md', '.csv', '.tsv', '.xlsx', '.xls', '.xlsm',
    '.py', '.pyc', '.js', '.css', '.html', '.json', '.yaml', '.yml', '.xml',
    '.pdf', '.doc', '.docx', '.png', '.jpg', '.jpeg', '.bmp', '.zip', '.7z', '.rar',
  ]);
  const BODY_NAMES = new Set(['body', 'external', 'skin', 'patient', 'outline']);
  const CI_RI_FRACTION = 0.95;

  const PLAN_HEADERS = [
    'Patient_Name',
    'Patient_ID',
    'Plan_Label',
    'Technique',
    'Prescription_Dose (Gy)',
    'Number_of_Fractions',
    'Jaw_Size_Y (cm)',
    'Pitch',
    'Total_BOT (s)',
    'Total_MF',
    'Mean_LOT (ms)',
    'Approx_MU',
    'Mean_Couch_Speed (mm/s)',
  ];

  // Sequence tags we parse in Implicit VR Little Endian (where VR is not encoded).
  const KNOWN_SQ_TAGS = new Set([
    '30040050', // DVHSequence
    '30040060', // DVHReferencedROISequence
    '30060010', // ReferencedFrameOfReferenceSequence
    '30060020', // StructureSetROISequence
    '30060080', // RTROIObservationsSequence
    '300a0010', // DoseReferenceSequence
    '300a0070', // FractionGroupSequence
    '300a00b0', // BeamSequence
    '300a00b6', // BeamLimitingDeviceSequence
    '300a0111', // ControlPointSequence
    '300a011a', // BeamLimitingDevicePositionSequence
    '300c0002', // ReferencedRTPlanSequence
    '300c0004', // ReferencedBeamSequence
    '300c0006', // ReferencedBeamSequence (in FractionGroup)
    '300c0060', // ReferencedStructureSetSequence
    '300c0080', // ReferencedDoseSequence
  ]);

  // Sequence tags whose contents we skip cleanly to keep parsing fast and low-RAM.
  const SKIP_SQ_TAGS = new Set([
    '30060039', // ROIContourSequence (can be megabytes of polygon points)
    '30060012', // RTReferencedStudySequence
    '30060014', // RTReferencedSeriesSequence
    '30060016', // ContourImageSequence
    '300a0180', // PatientSetupSequence
  ]);

  // Known Explicit VRs using a 4-byte length field (after 2 reserved bytes).
  const LONG_LENGTH_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'SQ', 'SV', 'UC', 'UN', 'UR', 'UT', 'UV']);

  const textDecoder = new TextDecoder('latin1');

  function tagKey(group, elem) {
    return group.toString(16).padStart(4, '0') + elem.toString(16).padStart(4, '0');
  }

  function decodeString(bytes, start, end) {
    let s = textDecoder.decode(bytes.subarray(start, end));
    // Strip trailing null bytes and spaces per DICOM padding rules.
    return s.replace(/[\x00 ]+$/g, '').trim();
  }

  function readAsciiVR(bytes, pos) {
    if (pos + 2 > bytes.length) return '';
    const c1 = bytes[pos];
    const c2 = bytes[pos + 1];
    if (c1 >= 65 && c1 <= 90 && c2 >= 65 && c2 <= 90) {
      return String.fromCharCode(c1, c2);
    }
    return '';
  }

  /**
   * Minimal, fast Little-Endian DICOM parser supporting Implicit VR & Explicit VR.
   * Stops at `stopBeforeTag` (e.g. '7fe00010' for PixelData) or end of buffer.
   */
  function parseDicom(arrayBufferOrBytes, options) {
    options = options || {};
    const bytes = arrayBufferOrBytes instanceof Uint8Array
      ? arrayBufferOrBytes
      : new Uint8Array(arrayBufferOrBytes);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = bytes.length;
    const stopBeforeTag = options.stopBeforeTag ? options.stopBeforeTag.toLowerCase() : null;
    const parsePrivate = options.parsePrivate !== false;
    const skipLargeTags = options.skipLargeTags !== false;

    let pos = 0;
    let implicitVR = true;
    let metaEnd = 0;
    let truncated = false;

    // Check DICM preamble at offset 128
    if (len >= 132 &&
        bytes[128] === 0x44 && bytes[129] === 0x49 &&
        bytes[130] === 0x43 && bytes[131] === 0x4d) {
      pos = 132;
      // File Meta Information (group 0002) is always Explicit VR Little Endian
      let transferSyntax = '';
      while (pos + 8 <= len) {
        const g = view.getUint16(pos, true);
        if (g !== 0x0002) break;
        const e = view.getUint16(pos + 2, true);
        const vr = readAsciiVR(bytes, pos + 4);
        let vl = 0;
        let hdr = 8;
        if (LONG_LENGTH_VRS.has(vr)) {
          if (pos + 12 > len) { truncated = true; break; }
          vl = view.getUint32(pos + 8, true);
          hdr = 12;
        } else {
          vl = view.getUint16(pos + 6, true);
          hdr = 8;
        }
        const vs = pos + hdr;
        const ve = vs + vl;
        if (ve > len) { truncated = true; break; }
        if (e === 0x0010) {
          transferSyntax = decodeString(bytes, vs, ve);
        }
        pos = ve;
      }
      metaEnd = pos;
      if (transferSyntax === '1.2.840.10008.1.2') {
        implicitVR = true;
      } else if (transferSyntax === '1.2.840.10008.1.2.2') {
        throw new Error('Big Endian DICOM transfer syntax is not supported.');
      } else if (transferSyntax) {
        implicitVR = false;
      }
    } else if (len >= 8) {
      // Heuristic when DICM preamble is absent: check if bytes 4..6 are valid VR
      const vr = readAsciiVR(bytes, 4);
      implicitVR = !vr;
    }

    function skipUndefinedLengthItem() {
      let depth = 1;
      while (pos + 8 <= len && depth > 0) {
        const g = view.getUint16(pos, true);
        const e = view.getUint16(pos + 2, true);
        if (g === 0xfffe) {
          const vl = view.getUint32(pos + 4, true);
          pos += 8;
          if (e === 0xe00d) {
            depth -= 1;
          } else if (e === 0xe000 && vl === 0xffffffff) {
            depth += 1;
          } else if (e === 0xe000 && vl !== 0xffffffff) {
            pos += vl;
          }
          continue;
        }
        if (implicitVR) {
          const vl = view.getUint32(pos + 4, true);
          pos += 8;
          if (vl === 0xffffffff) {
            skipUndefinedLengthSequence();
          } else {
            pos += vl;
          }
        } else {
          const vr = readAsciiVR(bytes, pos + 4);
          let vl, hdr;
          if (LONG_LENGTH_VRS.has(vr)) {
            if (pos + 12 > len) { truncated = true; return; }
            vl = view.getUint32(pos + 8, true);
            hdr = 12;
          } else {
            vl = view.getUint16(pos + 6, true);
            hdr = 8;
          }
          pos += hdr;
          if (vl === 0xffffffff) {
            skipUndefinedLengthSequence();
          } else {
            pos += vl;
          }
        }
      }
      if (depth > 0) truncated = true;
    }

    function skipUndefinedLengthSequence() {
      while (pos + 8 <= len) {
        const g = view.getUint16(pos, true);
        const e = view.getUint16(pos + 2, true);
        const vl = view.getUint32(pos + 4, true);
        pos += 8;
        if (g === 0xfffe && e === 0xe0dd) return;
        if (g === 0xfffe && e === 0xe000) {
          if (vl === 0xffffffff) {
            skipUndefinedLengthItem();
          } else {
            pos += vl;
          }
        } else {
          // Unexpected tag; bail out safely
          truncated = true;
          return;
        }
      }
      truncated = true;
    }

    function parseSequence(seqEnd, isUndefined) {
      const items = [];
      while (pos + 8 <= len && (isUndefined || pos < seqEnd)) {
        const g = view.getUint16(pos, true);
        const e = view.getUint16(pos + 2, true);
        const vl = view.getUint32(pos + 4, true);
        pos += 8;
        if (g === 0xfffe && e === 0xe0dd) break;
        if (g === 0xfffe && e === 0xe000) {
          if (vl === 0xffffffff) {
            items.push(parseDataset(len, true));
          } else {
            const itemEnd = pos + vl;
            if (itemEnd > len) { truncated = true; break; }
            items.push(parseDataset(itemEnd, false));
            pos = itemEnd;
          }
        } else {
          truncated = true;
          break;
        }
      }
      return items;
    }

    function parseDataset(endPos, isItemUndefined) {
      const ds = {};
      while (pos + 8 <= len && (isItemUndefined || pos < endPos)) {
        const g = view.getUint16(pos, true);
        const e = view.getUint16(pos + 2, true);

        if (g === 0xfffe) {
          const vl = view.getUint32(pos + 4, true);
          pos += 8;
          if (e === 0xe00d && isItemUndefined) break;
          if (e === 0xe0dd) break;
          if (vl !== 0xffffffff) pos += vl;
          continue;
        }

        const key = tagKey(g, e);
        if (stopBeforeTag && !isItemUndefined && key >= stopBeforeTag) {
          return ds;
        }

        let vr = '';
        let vl = 0;
        let hdr = 8;
        if (implicitVR) {
          vl = view.getUint32(pos + 4, true);
          hdr = 8;
        } else {
          vr = readAsciiVR(bytes, pos + 4);
          if (LONG_LENGTH_VRS.has(vr)) {
            if (pos + 12 > len) { truncated = true; break; }
            vl = view.getUint32(pos + 8, true);
            hdr = 12;
          } else {
            vl = view.getUint16(pos + 6, true);
            hdr = 8;
          }
        }

        const vs = pos + hdr;
        const isUndef = vl === 0xffffffff;
        const isPrivate = (g % 2) === 1;

        if (SKIP_SQ_TAGS.has(key) && skipLargeTags) {
          pos = vs;
          if (isUndef) {
            skipUndefinedLengthSequence();
          } else {
            if (vs + vl > len) { truncated = true; break; }
            pos = vs + vl;
          }
          continue;
        }

        const isKnownSQ = vr === 'SQ' || isUndef || (implicitVR && KNOWN_SQ_TAGS.has(key));
        if (isKnownSQ) {
          // Verify whether an implicit defined-length tag actually starts with item tag FFFE,E000
          const looksLikeSQ = vr === 'SQ' || isUndef || vl === 0 ||
            (vs + 4 <= len && view.getUint16(vs, true) === 0xfffe && view.getUint16(vs + 2, true) === 0xe000);
          if (looksLikeSQ) {
            pos = vs;
            if (vl === 0) {
              ds[key] = [];
            } else if (isUndef) {
              ds[key] = parseSequence(len, true);
            } else {
              if (vs + vl > len) { truncated = true; break; }
              ds[key] = parseSequence(vs + vl, false);
              pos = vs + vl;
            }
            continue;
          }
        }

        const ve = vs + vl;
        if (ve > len) {
          truncated = true;
          break;
        }
        pos = ve;

        if (isPrivate && !parsePrivate) continue;
        // Skip PixelData / giant binary blobs if reached
        if (key === '7fe00010') break;
        if (vl > 2 * 1024 * 1024 && skipLargeTags) continue;

        ds[key] = { vr, bytes: bytes.subarray(vs, ve) };
      }
      return ds;
    }

    const data = parseDataset(len, false);
    return { data, truncated, metaEnd, implicitVR };
  }

  function getString(ds, key) {
    const el = ds && ds[key.toLowerCase()];
    if (!el || Array.isArray(el) || !el.bytes) return '';
    return decodeString(el.bytes, 0, el.bytes.length);
  }

  function getFloat(ds, key) {
    const s = getString(ds, key);
    if (!s) return null;
    const first = s.split('\\')[0].trim();
    const v = Number(first);
    return Number.isFinite(v) ? v : null;
  }

  function getFloatList(ds, key) {
    const s = getString(ds, key);
    if (!s) return [];
    const out = [];
    const parts = s.split('\\');
    for (let i = 0; i < parts.length; i++) {
      const t = parts[i].trim();
      if (!t) continue;
      const v = Number(t);
      if (Number.isFinite(v)) out.push(v);
    }
    return out;
  }

  function getInt(ds, key) {
    const v = getFloat(ds, key);
    return v === null ? null : Math.round(v);
  }

  function getSeq(ds, key) {
    const el = ds && ds[key.toLowerCase()];
    return Array.isArray(el) ? el : [];
  }

  /**
   * Find private creator block prefix (e.g. group 0x300d, 'TOMO_HA_01' -> '300d10').
   */
  function findPrivateBlockPrefix(ds, groupHex, creatorName) {
    const target = creatorName.toLowerCase();
    for (let block = 0x10; block <= 0xff; block++) {
      const k = groupHex + '00' + block.toString(16).padStart(2, '0');
      const s = getString(ds, k);
      if (s && s.toLowerCase() === target) {
        return groupHex + block.toString(16).padStart(2, '0');
      }
    }
    // Fallback to standard block 0x10 if creator tag wasn't repeated on sub-item
    return groupHex + '10';
  }

  function getPrivString(ds, prefix, offsetHex) {
    return getString(ds, prefix + offsetHex);
  }

  function getPrivFloat(ds, prefix, offsetHex) {
    const s = getPrivString(ds, prefix, offsetHex);
    if (!s) return null;
    const v = Number(s);
    return Number.isFinite(v) ? v : null;
  }

  // -------------------------------------------------------------------------
  // Normalization & config text parsers
  // -------------------------------------------------------------------------

  function normalizeName(name) {
    return String(name == null ? '' : name).trim().toLowerCase().replace(/[\s_]+/g, '');
  }

  function naturalSortKey(text) {
    return String(text).split(/(\d+)/).map(function (tok) {
      return /^\d+$/.test(tok) ? { n: true, v: Number(tok) } : { n: false, v: tok.toLowerCase() };
    });
  }

  function naturalCompare(a, b) {
    const ka = naturalSortKey(a);
    const kb = naturalSortKey(b);
    const m = Math.min(ka.length, kb.length);
    for (let i = 0; i < m; i++) {
      if (ka[i].n && kb[i].n) {
        if (ka[i].v !== kb[i].v) return ka[i].v - kb[i].v;
      } else {
        const sa = String(ka[i].v);
        const sb = String(kb[i].v);
        if (sa !== sb) return sa < sb ? -1 : 1;
      }
    }
    return ka.length - kb.length;
  }

  function stripBOM(text) {
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  }

  function parseVoiMap(text) {
    const normToCanonical = {};
    const canonicalAliases = {};
    const lines = stripBOM(text).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf(':');
      if (idx === -1) {
        throw new Error('Invalid line ' + (i + 1) + ' in VOI_map: missing ":" -> ' + line);
      }
      const canonicalNorm = normalizeName(line.slice(0, idx));
      if (!canonicalNorm) {
        throw new Error('Invalid line ' + (i + 1) + ' in VOI_map: empty VOI name.');
      }
      if (!canonicalAliases[canonicalNorm]) canonicalAliases[canonicalNorm] = [canonicalNorm];
      const group = canonicalAliases[canonicalNorm];
      normToCanonical[canonicalNorm] = canonicalNorm;

      const aliases = line.slice(idx + 1).split(',');
      for (let j = 0; j < aliases.length; j++) {
        const aliasNorm = normalizeName(aliases[j]);
        if (!aliasNorm) continue;
        if (group.indexOf(aliasNorm) === -1) group.push(aliasNorm);
        normToCanonical[aliasNorm] = canonicalNorm;
      }
    }
    return { normToCanonical, canonicalAliases };
  }

  function parseDxVx(text) {
    const entries = [];
    const lines = stripBOM(text).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf(':');
      if (idx === -1) {
        throw new Error('Invalid line ' + (i + 1) + ' in DX_VX: missing ":" -> ' + line);
      }
      const voiName = line.slice(0, idx).trim();
      const metrics = line.slice(idx + 1).split(',').map(function (m) { return m.trim(); }).filter(Boolean);
      if (!voiName) throw new Error('Invalid line ' + (i + 1) + ' in DX_VX: empty VOI name.');
      if (!metrics.length) throw new Error('Invalid line ' + (i + 1) + ' in DX_VX: no metrics for ' + voiName);
      entries.push({ voiName, metrics });
    }
    return entries;
  }

  function parseTargetSpec(text) {
    const entries = [];
    const lines = stripBOM(text).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf(':');
      if (idx === -1) {
        throw new Error('Invalid line ' + (i + 1) + ' in Target: missing ":" -> ' + line);
      }
      const lhs = line.slice(0, idx).trim();
      let voiName = lhs;
      let rxGy = null;
      const eq = lhs.lastIndexOf('=');
      if (eq !== -1) {
        voiName = lhs.slice(0, eq).trim();
        const rxStr = lhs.slice(eq + 1).trim().replace(/\s*gy\s*$/i, '');
        const parsed = Number(rxStr);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new Error('Invalid Rx dose on line ' + (i + 1) + ' in Target: ' + rxStr);
        }
        rxGy = parsed;
      }
      const metrics = line.slice(idx + 1).split(',').map(function (m) { return m.trim(); }).filter(Boolean);
      if (!voiName) throw new Error('Invalid line ' + (i + 1) + ' in Target: empty VOI name.');
      if (!metrics.length) throw new Error('Invalid line ' + (i + 1) + ' in Target: no metrics for ' + voiName);
      entries.push({ voiName, rxGy, metrics });
    }
    return entries;
  }

  // -------------------------------------------------------------------------
  // ROI matching & DVH extraction
  // -------------------------------------------------------------------------

  function extractRoiInfo(rtssDs) {
    const roiNames = {};
    const roiSeq = getSeq(rtssDs, '30060020');
    for (let i = 0; i < roiSeq.length; i++) {
      const num = getInt(roiSeq[i], '30060022');
      const name = getString(roiSeq[i], '30060026');
      if (num !== null) roiNames[num] = name;
    }
    const roiTypes = {};
    const obsSeq = getSeq(rtssDs, '30060080');
    for (let i = 0; i < obsSeq.length; i++) {
      const num = getInt(obsSeq[i], '30060084');
      const rtype = getString(obsSeq[i], '300600a4').toUpperCase();
      if (num !== null) roiTypes[num] = rtype;
    }
    return { roiNames, roiTypes };
  }

  function matchRoi(requestedVoi, roiNames, voiMap) {
    const lookup = {};
    const nums = Object.keys(roiNames).map(Number).sort(function (a, b) { return a - b; });
    for (let i = 0; i < nums.length; i++) {
      const num = nums[i];
      const norm = normalizeName(roiNames[num]);
      if (!lookup[norm]) lookup[norm] = [];
      lookup[norm].push({ num, name: roiNames[num] });
    }
    const reqNorm = normalizeName(requestedVoi);
    const candidates = [reqNorm];
    const canonical = voiMap.normToCanonical[reqNorm];
    if (canonical && voiMap.canonicalAliases[canonical]) {
      const aliases = voiMap.canonicalAliases[canonical];
      for (let i = 0; i < aliases.length; i++) {
        if (candidates.indexOf(aliases[i]) === -1) candidates.push(aliases[i]);
      }
    }
    for (let i = 0; i < candidates.length; i++) {
      const hits = lookup[candidates[i]];
      if (hits && hits.length > 0) {
        return { roiNum: hits[0].num, roiName: hits[0].name, ambiguous: hits.length > 1 ? hits : null };
      }
    }
    return { roiNum: null, roiName: null, ambiguous: null };
  }

  function findBodyRoi(roiNames, roiTypes) {
    const nums = Object.keys(roiNames).map(Number).sort(function (a, b) { return a - b; });
    for (let i = 0; i < nums.length; i++) {
      if (roiTypes[nums[i]] === 'EXTERNAL') {
        return { roiNum: nums[i], roiName: roiNames[nums[i]] };
      }
    }
    for (let i = 0; i < nums.length; i++) {
      if (BODY_NAMES.has(normalizeName(roiNames[nums[i]]))) {
        return { roiNum: nums[i], roiName: roiNames[nums[i]] };
      }
    }
    return { roiNum: null, roiName: null };
  }

  function parseEmbeddedDvh(rtdoseDs) {
    const dvhs = {};
    const doseUnitsGlobal = (getString(rtdoseDs, '30040002') || 'GY').toUpperCase();
    const seq = getSeq(rtdoseDs, '30040050');

    for (let i = 0; i < seq.length; i++) {
      const item = seq[i];
      const refs = getSeq(item, '30040060');
      if (!refs.length) continue;
      const roiNum = getInt(refs[0], '30060084');
      if (roiNum === null) continue;

      const raw = getFloatList(item, '30040058');
      if (raw.length < 2 || raw.length % 2 !== 0) continue;

      const scale = getFloat(item, '30040052') || 1.0;
      const units = (getString(item, '30040002') || doseUnitsGlobal).toUpperCase();
      const unitFactor = units === 'CGY' ? 0.01 : 1.0;
      const nBins = raw.length / 2;

      const dLower = new Float64Array(nBins);
      const volsRaw = new Float64Array(nBins);
      let running = 0.0;
      for (let b = 0; b < nBins; b++) {
        dLower[b] = running;
        running += raw[2 * b] * scale * unitFactor;
        volsRaw[b] = raw[2 * b + 1];
      }
      const dMaxEdge = running;

      const dvhType = (getString(item, '30040001') || 'CUMULATIVE').toUpperCase();
      let vCurve = new Float64Array(nBins);
      if (dvhType === 'DIFFERENTIAL') {
        let acc = 0.0;
        for (let b = nBins - 1; b >= 0; b--) {
          acc += volsRaw[b];
          vCurve[b] = acc;
        }
      } else {
        vCurve.set(volsRaw);
      }

      // Ensure non-decreasing dose and monotonic non-increasing volume
      const indices = Array.from({ length: nBins }, function (_, k) { return k; });
      indices.sort(function (a, b) { return dLower[a] - dLower[b] || a - b; });
      const dSorted = [];
      const vSorted = [];
      let minVol = Infinity;
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k];
        minVol = Math.min(minVol, vCurve[idx]);
        dSorted.push(dLower[idx]);
        vSorted.push(minVol);
      }
      if (dMaxEdge > dSorted[dSorted.length - 1] && vSorted[vSorted.length - 1] > 0) {
        dSorted.push(dMaxEdge);
        vSorted.push(0.0);
      }

      const totalVol = vSorted[0];
      const volUnits = (getString(item, '30040054') || 'CM3').toUpperCase();

      const optDose = function (tag) {
        const v = getFloat(item, tag);
        return v === null ? null : v * unitFactor;
      };

      let maxGy = optDose('30040072');
      let meanGy = optDose('30040074');
      let minGy = optDose('30040070');

      if (meanGy === null && totalVol > 0) {
        let area = 0.0;
        for (let k = 0; k < dSorted.length - 1; k++) {
          area += 0.5 * (vSorted[k] + vSorted[k + 1]) * (dSorted[k + 1] - dSorted[k]);
        }
        if (dSorted[0] > 0) area += vSorted[0] * dSorted[0];
        meanGy = area / totalVol;
      }
      if (maxGy === null) {
        maxGy = 0.0;
        for (let k = dSorted.length - 1; k >= 0; k--) {
          if (vSorted[k] > 0) { maxGy = dSorted[k]; break; }
        }
      }
      if (minGy === null) {
        minGy = dSorted[0];
        for (let k = 0; k < dSorted.length; k++) {
          if (vSorted[k] < totalVol) { minGy = dSorted[k]; break; }
        }
      }

      dvhs[roiNum] = {
        dGy: dSorted,
        vRaw: vSorted,
        totalVol,
        volUnits,
        meanGy,
        maxGy,
        minGy,
        source: 'RTDOSE.DVHSequence',
      };
    }
    return dvhs;
  }

  function interpLinear(x, xs, ys, leftVal, rightVal) {
    if (!xs.length) return 0;
    if (x <= xs[0]) return leftVal !== undefined ? leftVal : ys[0];
    const last = xs.length - 1;
    if (x >= xs[last]) return rightVal !== undefined ? rightVal : ys[last];
    // Binary search
    let lo = 0;
    let hi = last;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= x) lo = mid;
      else hi = mid;
    }
    const dx = xs[hi] - xs[lo];
    if (dx === 0) return ys[hi];
    return ys[lo] + ((x - xs[lo]) / dx) * (ys[hi] - ys[lo]);
  }

  function interpVolAtDose(dvh, doseGy) {
    return interpLinear(doseGy, dvh.dGy, dvh.vRaw, dvh.totalVol, 0.0);
  }

  function interpDoseAtVolume(dvh, targetVol) {
    const total = dvh.totalVol;
    if (total <= 0) return null;
    if (targetVol <= 0) return dvh.maxGy;
    if (targetVol >= total) return dvh.minGy;

    // Reverse so volume is non-decreasing; keep first occurrence of each unique volume
    // (matches numpy.unique(v_rev, return_index=True) in extract_dx_vx.py).
    const seen = new Set();
    const uniqV = [];
    const uniqD = [];
    for (let i = dvh.vRaw.length - 1; i >= 0; i--) {
      const v = dvh.vRaw[i];
      if (!seen.has(v)) {
        seen.add(v);
        uniqV.push(v);
        uniqD.push(dvh.dGy[i]);
      }
    }
    if (uniqV.length < 2) return dvh.dGy[0];
    return interpLinear(targetVol, uniqV, uniqD, uniqD[0], uniqD[uniqD.length - 1]);
  }

  function roundTo(val, decimals) {
    if (val === null || val === undefined || !Number.isFinite(val)) return null;
    const f = Math.pow(10, decimals);
    return Math.round((val + Number.EPSILON) * f) / f;
  }

  function computeOarMetric(dvh, metricStr) {
    const m = metricStr.trim();
    const ml = m.toLowerCase();
    if (ml === 'mean' || ml === 'dmean') return { value: dvh.meanGy, unit: 'Gy' };
    if (ml === 'max' || ml === 'dmax') return { value: dvh.maxGy, unit: 'Gy' };
    if (ml === 'min' || ml === 'dmin') return { value: dvh.minGy, unit: 'Gy' };

    const vm = ml.match(/^v\s*(\d+(?:\.\d+)?)\s*(%|pct|cc|cm3|gy)?$/);
    if (vm) {
      const doseThresh = Number(vm[1]);
      const suffix = vm[2] || '%';
      if (dvh.totalVol <= 0) return { value: null, unit: (suffix === 'cc' || suffix === 'cm3') ? 'cc' : '%' };
      const volAtD = interpVolAtDose(dvh, doseThresh);
      if (suffix === 'cc' || suffix === 'cm3') {
        if (dvh.volUnits === 'PERCENT') {
          throw new Error('Cannot compute absolute volume metric ' + m + ': DVH volume units are PERCENT.');
        }
        return { value: volAtD, unit: 'cc' };
      }
      return { value: (volAtD / dvh.totalVol) * 100.0, unit: '%' };
    }

    const dm = ml.match(/^d\s*(\d+(?:\.\d+)?)\s*(%|pct|cc|cm3)?$/);
    if (dm) {
      const volThresh = Number(dm[1]);
      const suffix = dm[2] || '%';
      let targetVol;
      if (suffix === 'cc' || suffix === 'cm3') {
        if (dvh.volUnits === 'PERCENT') {
          throw new Error('Cannot compute absolute volume metric ' + m + ': DVH volume units are PERCENT.');
        }
        targetVol = volThresh;
      } else {
        targetVol = (volThresh / 100.0) * dvh.totalVol;
      }
      return { value: interpDoseAtVolume(dvh, targetVol), unit: 'Gy' };
    }

    throw new Error('Unsupported OAR metric specification: ' + metricStr);
  }

  function computeTargetMetric(dvh, metricStr, rxGy, bodyDvh) {
    const m = metricStr.trim();
    const ml = m.toLowerCase();
    if (ml === 'mean' || ml === 'dmean') return { value: dvh.meanGy, unit: 'Gy', note: null };
    if (ml === 'max' || ml === 'dmax') return { value: dvh.maxGy, unit: 'Gy', note: null };
    if (ml === 'min' || ml === 'dmin') return { value: dvh.minGy, unit: 'Gy', note: null };

    if (ml === 'hi' || ml === 'homogeneityindex') {
      const d2 = interpDoseAtVolume(dvh, 0.02 * dvh.totalVol);
      const d50 = interpDoseAtVolume(dvh, 0.50 * dvh.totalVol);
      const d98 = interpDoseAtVolume(dvh, 0.98 * dvh.totalVol);
      if (d2 === null || d98 === null || d50 === null || d50 <= 0) {
        return { value: null, unit: '', note: 'HI could not be calculated (invalid D2/D50/D98).' };
      }
      return { value: (d2 - d98) / d50, unit: '', note: null };
    }

    if (ml === 'ci' || ml === 'paddickci' || ml === 'conformityindex') {
      if (rxGy === null || rxGy === undefined) {
        return { value: null, unit: '', note: 'Rx missing (set Default Rx or Target=Rx in Target.txt).' };
      }
      if (!bodyDvh) {
        return { value: null, unit: '', note: 'Body/EXTERNAL ROI missing for Paddick CI.' };
      }
      if (dvh.volUnits === 'PERCENT' || bodyDvh.volUnits === 'PERCENT') {
        return { value: null, unit: '', note: 'Paddick CI requires absolute volume DVHs (cm3).' };
      }
      const refDose = CI_RI_FRACTION * rxGy;
      const tv = dvh.totalVol;
      const tvRi = interpVolAtDose(dvh, refDose);
      const vRi = interpVolAtDose(bodyDvh, refDose);
      if (tv <= 0 || vRi <= 0) {
        return { value: null, unit: '', note: 'Zero TV or Body V_RI at ' + refDose.toFixed(2) + ' Gy.' };
      }
      return { value: (tvRi * tvRi) / (tv * vRi), unit: '', note: null };
    }

    const vm = ml.match(/^v\s*(\d+(?:\.\d+)?)\s*(%|pct|gy|cc|cm3)?$/);
    if (vm) {
      const num = Number(vm[1]);
      const suffix = vm[2] || '%';
      if (dvh.totalVol <= 0) return { value: null, unit: '%', note: null };
      let doseThresh;
      if (suffix === 'gy') {
        doseThresh = num;
      } else {
        if (rxGy === null || rxGy === undefined) {
          return { value: null, unit: '%', note: 'Rx missing (set Default Rx or Target=Rx in Target.txt).' };
        }
        doseThresh = (num / 100.0) * rxGy;
      }
      const volAtD = interpVolAtDose(dvh, doseThresh);
      if (suffix === 'cc' || suffix === 'cm3') {
        if (dvh.volUnits === 'PERCENT') {
          throw new Error('Cannot compute absolute volume metric ' + m + ': DVH volume units are PERCENT.');
        }
        return { value: volAtD, unit: 'cc', note: null };
      }
      return { value: (volAtD / dvh.totalVol) * 100.0, unit: '%', note: null };
    }

    const dm = ml.match(/^d\s*(\d+(?:\.\d+)?)\s*(%|pct|cc|cm3)?$/);
    if (dm) {
      const volThresh = Number(dm[1]);
      const suffix = dm[2] || '%';
      let targetVol;
      if (suffix === 'cc' || suffix === 'cm3') {
        if (dvh.volUnits === 'PERCENT') {
          throw new Error('Cannot compute absolute volume metric ' + m + ': DVH volume units are PERCENT.');
        }
        targetVol = volThresh;
      } else {
        targetVol = (volThresh / 100.0) * dvh.totalVol;
      }
      return { value: interpDoseAtVolume(dvh, targetVol), unit: 'Gy', note: null };
    }

    throw new Error('Unsupported Target metric specification: ' + metricStr);
  }

  function inferOarUnit(metricStr) {
    const ml = metricStr.trim().toLowerCase();
    if (ml === 'mean' || ml === 'dmean' || ml === 'max' || ml === 'dmax' || ml === 'min' || ml === 'dmin') return 'Gy';
    const vm = ml.match(/^v\s*(\d+(?:\.\d+)?)\s*(%|pct|cc|cm3|gy)?$/);
    if (vm) return (vm[2] === 'cc' || vm[2] === 'cm3') ? 'cc' : '%';
    if (/^d\s*(\d+(?:\.\d+)?)\s*(%|pct|cc|cm3)?$/.test(ml)) return 'Gy';
    return '';
  }

  function inferTargetUnit(metricStr) {
    const ml = metricStr.trim().toLowerCase();
    if (ml === 'hi' || ml === 'homogeneityindex' || ml === 'ci' || ml === 'paddickci' || ml === 'conformityindex') return '';
    if (ml === 'mean' || ml === 'dmean' || ml === 'max' || ml === 'dmax' || ml === 'min' || ml === 'dmin') return 'Gy';
    const vm = ml.match(/^v\s*(\d+(?:\.\d+)?)\s*(%|pct|gy|cc|cm3)?$/);
    if (vm) return (vm[2] === 'cc' || vm[2] === 'cm3') ? 'cc' : '%';
    if (/^d\s*(\d+(?:\.\d+)?)\s*(%|pct|cc|cm3)?$/.test(ml)) return 'Gy';
    return '';
  }

  function formatHeader(voiName, metricStr, unit) {
    return unit ? (voiName + '_' + metricStr + ' (' + unit + ')') : (voiName + '_' + metricStr);
  }

  function buildOarHeaders(oarRequests) {
    const headers = ['Patient_Name', 'Patient_ID'];
    for (let i = 0; i < oarRequests.length; i++) {
      const r = oarRequests[i];
      for (let j = 0; j < r.metrics.length; j++) {
        headers.push(formatHeader(r.voiName, r.metrics[j], inferOarUnit(r.metrics[j])));
      }
    }
    return headers;
  }

  function buildTargetHeaders(targetRequests) {
    const headers = ['Patient_Name', 'Patient_ID'];
    const indexCols = new Set();
    for (let i = 0; i < targetRequests.length; i++) {
      const r = targetRequests[i];
      for (let j = 0; j < r.metrics.length; j++) {
        const m = r.metrics[j];
        headers.push(formatHeader(r.voiName, m, inferTargetUnit(m)));
        const ml = m.trim().toLowerCase();
        if (ml === 'hi' || ml === 'homogeneityindex' || ml === 'ci' || ml === 'paddickci' || ml === 'conformityindex') {
          indexCols.add(headers.length); // 1-based for ExcelJS
        }
      }
    }
    return { headers, indexCols };
  }

  // -------------------------------------------------------------------------
  // RTPLAN extraction (matches extract_dx_vx.py)
  // -------------------------------------------------------------------------

  function parseDoseRateMuPerMin(ds) {
    const candidates = [getString(ds, '00081010')]; // StationName
    const beams = getSeq(ds, '300a00b0');
    for (let i = 0; i < beams.length; i++) {
      candidates.push(getString(beams[i], '300a00b2')); // TreatmentMachineName
    }
    for (let i = 0; i < candidates.length; i++) {
      const m = candidates[i].match(/(\d+(?:\.\d+)?)\s*MU/i);
      if (m) {
        const rate = Number(m[1]);
        if (rate > 0) return { rate, usedDefault: false };
      }
    }
    return { rate: 1000.0, usedDefault: true };
  }

  function extractRtplanMetrics(ds) {
    const planNotes = [];
    const prefix = findPrivateBlockPrefix(ds, '300d', 'TOMO_HA_01');
    const planLabel = getString(ds, '300a0002') || getString(ds, '300a0003');

    const rawMode = (getPrivString(ds, prefix, 'a4') || '').toUpperCase();
    const beams = getSeq(ds, '300a00b0');
    let technique = null;
    if (rawMode.indexOf('FIXED') !== -1 || rawMode.indexOf('DIRECT') !== -1) {
      technique = 'Direct';
    } else if (rawMode.indexOf('HELICAL') !== -1) {
      technique = 'Helical';
    } else {
      const rotDirs = new Set();
      for (let i = 0; i < beams.length; i++) {
        const cps = getSeq(beams[i], '300a0111');
        if (cps.length) rotDirs.add((getString(cps[0], '300a011f') || 'NONE').toUpperCase());
      }
      if (rotDirs.size > 0 && !(rotDirs.size === 1 && rotDirs.has('NONE'))) {
        technique = 'Helical';
      } else if (beams.length > 0) {
        technique = 'Direct';
      }
      if (rawMode) planNotes.push('RTPLAN mode tag=' + rawMode);
    }

    // Fractions & referenced beam metersets/doses
    const fgSeq = getSeq(ds, '300a0070');
    let nFx = null;
    const refBeams = {};
    if (fgSeq.length) {
      nFx = getInt(fgSeq[0], '300a0078');
      const rbs = getSeq(fgSeq[0], '300c0004');
      for (let i = 0; i < rbs.length; i++) {
        const bnum = getInt(rbs[i], '300c0006');
        if (bnum !== null) refBeams[bnum] = rbs[i];
      }
    }

    // Prescription dose (Gy)
    let rxGy = null;
    const drSeq = getSeq(ds, '300a0010');
    const drDoses = [];
    for (let i = 0; i < drSeq.length; i++) {
      const d = getFloat(drSeq[i], '300a0026');
      if (d !== null) drDoses.push(d);
    }
    if (drDoses.length) {
      rxGy = Math.max.apply(null, drDoses);
    } else if (nFx) {
      let sumBeamDose = 0;
      let count = 0;
      const keys = Object.keys(refBeams);
      for (let i = 0; i < keys.length; i++) {
        const bd = getFloat(refBeams[keys[i]], '300a0084');
        if (bd !== null) { sumBeamDose += bd; count++; }
      }
      if (count > 0) rxGy = sumBeamDose * nFx;
    }

    // Jaw size Y (cm)
    let jawYMm = null;
    const jawTag = getPrivString(ds, prefix, 'c5');
    if (jawTag && jawTag.indexOf('\\') !== -1) {
      const pts = jawTag.split('\\').map(function (x) { return Number(x.trim()); }).filter(Number.isFinite);
      if (pts.length >= 2) jawYMm = Math.abs(pts[1] - pts[0]);
    }
    if (jawYMm === null) {
      let maxW = -1;
      for (let i = 0; i < beams.length; i++) {
        const cps = getSeq(beams[i], '300a0111');
        for (let j = 0; j < cps.length; j++) {
          const devs = getSeq(cps[j], '300a011a');
          for (let k = 0; k < devs.length; k++) {
            const dtype = getString(devs[k], '300a00b8');
            if (dtype === 'ASYMY' || dtype === 'Y') {
              const p = getFloatList(devs[k], '300a011c');
              if (p.length >= 2) maxW = Math.max(maxW, Math.abs(p[1] - p[0]));
            }
          }
        }
      }
      if (maxW >= 0) jawYMm = maxW;
    }
    const jawSizeYCm = jawYMm !== null ? jawYMm / 10.0 : null;

    // Pitch (for Helical plans)
    let pitch = null;
    if (technique === 'Helical') {
      const pPriv = getPrivFloat(ds, prefix, '60');
      if (pPriv !== null && pPriv >= 0.05 && pPriv <= 1.0) {
        pitch = pPriv;
      } else if (jawYMm && jawYMm > 0 && beams.length) {
        const cps = getSeq(beams[0], '300a0111');
        const gVals = [];
        const zVals = [];
        for (let j = 0; j < cps.length; j++) {
          const g = getFloat(cps[j], '300a011e');
          const iso = getFloatList(cps[j], '300a012c');
          if (g !== null && iso.length >= 3) {
            gVals.push(g);
            zVals.push(iso[2]);
          }
        }
        if (gVals.length > 2) {
          let unwrapped = 0;
          for (let j = 1; j < gVals.length; j++) {
            let diff = gVals[j] - gVals[j - 1];
            while (diff > 180) diff -= 360;
            while (diff < -180) diff += 360;
            unwrapped += diff;
          }
          const totalRot = Math.abs(unwrapped) / 360.0;
          if (totalRot > 0.5) {
            pitch = Math.abs(zVals[zVals.length - 1] - zVals[0]) / (totalRot * jawYMm);
            planNotes.push('Pitch derived from gantry/couch control points.');
          }
        }
      }
    }

    // BOT, MU, LOT, MF, Couch Speed
    const drInfo = parseDoseRateMuPerMin(ds);
    if (drInfo.usedDefault) {
      planNotes.push('MU rate not in machine name; assumed 1000 MU/min for Approx_MU.');
    }

    let totalTimeS = 0.0;
    let totalMu = 0.0;
    let hasTime = false;
    const allLotMs = [];
    const allOpenFrac = [];
    const couchSpeeds = [];

    for (let i = 0; i < beams.length; i++) {
      const b = beams[i];
      const bPrefix = findPrivateBlockPrefix(b, '300d', 'TOMO_HA_01');
      const bnum = getInt(b, '300a00c0');
      const rb = bnum !== null ? refBeams[bnum] : null;
      const unit = (getString(b, '300a00b3') || 'MINUTE').toUpperCase();
      const msVal = rb ? getFloat(rb, '300a0086') : null;

      let bTimeS = null;
      if (msVal !== null) {
        if (unit === 'MINUTE') {
          bTimeS = msVal * 60.0;
          totalTimeS += bTimeS;
          totalMu += msVal * drInfo.rate;
          hasTime = true;
        } else if (unit === 'MU') {
          totalMu += msVal;
          bTimeS = (msVal / drInfo.rate) * 60.0;
          totalTimeS += bTimeS;
          hasTime = true;
        }
      }

      const cps = getSeq(b, '300a0111');
      const bOpen = [];
      let nProj = 0;
      const activeZ = [];
      for (let j = 0; j < cps.length; j++) {
        const cp = cps[j];
        const cpPrefix = cp['300d0010'] ? findPrivateBlockPrefix(cp, '300d', 'TOMO_HA_01') : bPrefix;
        const leafStr = getPrivString(cp, cpPrefix, 'a7');
        if (leafStr) {
          const vals = leafStr.split('\\').map(function (t) { return Number(t.trim()); }).filter(Number.isFinite);
          if (vals.length) {
            nProj++;
            for (let k = 0; k < vals.length; k++) {
              if (vals[k] > 0) bOpen.push(vals[k]);
            }
            const iso = getFloatList(cp, '300a012c');
            if (iso.length >= 3) activeZ.push(iso[2]);
          }
        }
      }

      for (let k = 0; k < bOpen.length; k++) allOpenFrac.push(bOpen[k]);
      if (bTimeS && nProj > 0 && bOpen.length > 0) {
        const projTimeMs = (bTimeS / nProj) * 1000.0;
        for (let k = 0; k < bOpen.length; k++) allLotMs.push(bOpen[k] * projTimeMs);
      }

      let csVal = getPrivFloat(b, bPrefix, '80');
      if (csVal === null && bTimeS && bTimeS > 0 && activeZ.length >= 2) {
        csVal = Math.abs(activeZ[activeZ.length - 1] - activeZ[0]) / bTimeS;
      }
      if (csVal !== null) couchSpeeds.push(csVal);
    }

    let totalMf = getPrivFloat(ds, prefix, '14');
    if (totalMf === null && allOpenFrac.length > 0) {
      let sum = 0, mx = -Infinity;
      for (let k = 0; k < allOpenFrac.length; k++) {
        sum += allOpenFrac[k];
        if (allOpenFrac[k] > mx) mx = allOpenFrac[k];
      }
      totalMf = mx / (sum / allOpenFrac.length);
      planNotes.push('Total_MF estimated from max/mean open-leaf fraction.');
    }

    let meanLotMs = null;
    if (allLotMs.length > 0) {
      let s = 0;
      for (let k = 0; k < allLotMs.length; k++) s += allLotMs[k];
      meanLotMs = s / allLotMs.length;
    }

    let meanCouchSpeed = null;
    if (couchSpeeds.length > 0) {
      let s = 0;
      for (let k = 0; k < couchSpeeds.length; k++) s += couchSpeeds[k];
      meanCouchSpeed = s / couchSpeeds.length;
    }

    return {
      info: {
        'Plan_Label': planLabel,
        'Technique': technique,
        'Prescription_Dose (Gy)': roundTo(rxGy, 4),
        'Number_of_Fractions': nFx,
        'Jaw_Size_Y (cm)': roundTo(jawSizeYCm, 4),
        'Pitch': roundTo(pitch, 4),
        'Total_BOT (s)': hasTime ? roundTo(totalTimeS, 2) : null,
        'Total_MF': roundTo(totalMf, 4),
        'Mean_LOT (ms)': roundTo(meanLotMs, 2),
        'Approx_MU': hasTime ? roundTo(totalMu, 1) : null,
        'Mean_Couch_Speed (mm/s)': roundTo(meanCouchSpeed, 4),
      },
      notes: planNotes,
    };
  }

  return {
    SKIP_DIRS,
    NON_DICOM_EXTS,
    PLAN_HEADERS,
    CI_RI_FRACTION,
    parseDicom,
    getString,
    getFloat,
    getInt,
    getSeq,
    normalizeName,
    naturalCompare,
    parseVoiMap,
    parseDxVx,
    parseTargetSpec,
    extractRoiInfo,
    matchRoi,
    findBodyRoi,
    parseEmbeddedDvh,
    computeOarMetric,
    computeTargetMetric,
    buildOarHeaders,
    buildTargetHeaders,
    extractRtplanMetrics,
    roundTo,
  };
});
