(function () {
  'use strict';

  const C = window.DVHCore;

  const folderInput = document.getElementById('folderInput');
  const folderSummary = document.getElementById('folderSummary');
  const configPills = document.getElementById('configPills');
  const dxVxOverride = document.getElementById('dxVxOverride');
  const voiMapOverride = document.getElementById('voiMapOverride');
  const targetOverride = document.getElementById('targetOverride');
  const rxInput = document.getElementById('rxInput');
  const runBtn = document.getElementById('runBtn');
  const downloadBtn = document.getElementById('downloadBtn');
  const downloadCsvBtn = document.getElementById('downloadCsvBtn');
  const progressWrap = document.getElementById('progressWrap');
  const progressFill = document.getElementById('progressFill');
  const progressText = document.getElementById('progressText');
  const errorBox = document.getElementById('errorBox');
  const resultsCard = document.getElementById('resultsCard');
  const resultsSummary = document.getElementById('resultsSummary');
  const tabsEl = document.getElementById('tabs');
  const previewTable = document.getElementById('previewTable');
  const logBox = document.getElementById('logBox');

  let state = {
    allFiles: [],
    parentRootName: '',
    dxVxFile: null,
    voiMapFile: null,
    targetFile: null,
    result: null,
    activeSheet: 'OAR',
  };

  function showError(msg) {
    if (!msg) {
      errorBox.classList.add('hidden');
      errorBox.textContent = '';
      return;
    }
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  }

  function fileExt(name) {
    const i = name.lastIndexOf('.');
    return i === -1 ? '' : name.slice(i).toLowerCase();
  }

  function relPathOf(file) {
    return file.webkitRelativePath || file.name;
  }

  function dirOf(relPath) {
    const norm = relPath.replace(/\\/g, '/');
    const i = norm.lastIndexOf('/');
    return i === -1 ? '' : norm.slice(0, i);
  }

  function findConfigFile(rootFiles, preferredNames, regex) {
    for (let i = 0; i < preferredNames.length; i++) {
      const target = preferredNames[i].toLowerCase();
      const hit = rootFiles.find(function (f) { return f.name.toLowerCase() === target; });
      if (hit) return hit;
    }
    const candidates = rootFiles.filter(function (f) {
      const ext = fileExt(f.name);
      if (ext !== '.txt' && ext !== '') return false;
      const stem = ext ? f.name.slice(0, -ext.length) : f.name;
      return regex.test(stem);
    });
    candidates.sort(function (a, b) { return C.naturalCompare(a.name, b.name); });
    return candidates.length === 1 ? candidates[0] : (candidates.length > 1 ? { ambiguous: candidates } : null);
  }

  function updateConfigUI() {
    const pills = [];
    const addPill = function (label, fileObj, required) {
      if (fileObj && fileObj.ambiguous) {
        pills.push('<span class="pill warn">' + label + ': multiple matches (' +
          fileObj.ambiguous.map(function (f) { return f.name; }).join(', ') + ')</span>');
      } else if (fileObj) {
        pills.push('<span class="pill ok">' + label + ': ' + fileObj.name + '</span>');
      } else if (required) {
        pills.push('<span class="pill warn">' + label + ': not found</span>');
      } else {
        pills.push('<span class="pill">' + label + ': (optional - none)</span>');
      }
    };

    addPill('DX_VX', state.dxVxFile, true);
    addPill('VOI_map', state.voiMapFile, true);
    addPill('Target', state.targetFile, false);
    configPills.innerHTML = pills.join('');
    configPills.classList.remove('hidden');

    const ready = Boolean(
      state.allFiles.length &&
      state.dxVxFile && !state.dxVxFile.ambiguous &&
      state.voiMapFile && !state.voiMapFile.ambiguous &&
      (!state.targetFile || !state.targetFile.ambiguous)
    );
    runBtn.disabled = !ready;
  }

  folderInput.addEventListener('change', function () {
    showError('');
    const files = Array.from(folderInput.files || []);
    if (!files.length) return;

    state.allFiles = files;
    const firstRel = relPathOf(files[0]).replace(/\\/g, '/');
    const rootDir = firstRel.indexOf('/') !== -1 ? firstRel.split('/')[0] : '';
    state.parentRootName = rootDir;

    // Files sitting directly in the selected parent folder
    const rootFiles = files.filter(function (f) {
      return dirOf(relPathOf(f)) === rootDir;
    });

    state.dxVxFile = dxVxOverride.files[0] || findConfigFile(
      rootFiles,
      ['DX_VX.txt', 'Dx-VX.txt', 'dx_vx.txt', 'dx-vx.txt'],
      /dx[\s_-]*vx/i
    );
    state.voiMapFile = voiMapOverride.files[0] || findConfigFile(
      rootFiles,
      ['VOI_map.txt', 'voi_map.txt', 'VOI-map.txt'],
      /(voi[\s_-]*)?map/i
    );
    state.targetFile = targetOverride.files[0] || findConfigFile(
      rootFiles,
      ['Target.txt', 'target.txt', 'Targets.txt', 'targets.txt', 'PTV.txt'],
      /(target|ptv)/i
    );

    folderSummary.textContent = 'Selected "' + (rootDir || 'folder') + '" (' + files.length + ' files total).';
    updateConfigUI();
  });

  dxVxOverride.addEventListener('change', function () {
    if (dxVxOverride.files[0]) state.dxVxFile = dxVxOverride.files[0];
    updateConfigUI();
  });
  voiMapOverride.addEventListener('change', function () {
    if (voiMapOverride.files[0]) state.voiMapFile = voiMapOverride.files[0];
    updateConfigUI();
  });
  targetOverride.addEventListener('change', function () {
    if (targetOverride.files[0]) state.targetFile = targetOverride.files[0];
    updateConfigUI();
  });

  /**
   * Read only the header slice before PixelData (7FE0,0010) to avoid loading 100 MB+ buffers.
   */
  async function readDicomStopBeforePixels(file) {
    const sizes = [2 * 1024 * 1024, 8 * 1024 * 1024, 32 * 1024 * 1024, file.size];
    let lastParsed = null;
    for (let i = 0; i < sizes.length; i++) {
      const sz = Math.min(sizes[i], file.size);
      const buf = await file.slice(0, sz).arrayBuffer();
      const parsed = C.parseDicom(buf, { stopBeforeTag: '7fe00010', skipLargeTags: true });
      lastParsed = parsed;
      if (!parsed.truncated || sz >= file.size) {
        return parsed.data;
      }
    }
    return lastParsed ? lastParsed.data : {};
  }

  async function peekDicomHeader(file) {
    const sz = Math.min(64 * 1024, file.size);
    const buf = await file.slice(0, sz).arrayBuffer();
    const parsed = C.parseDicom(buf, { stopBeforeTag: '00200053', parsePrivate: false, skipLargeTags: true });
    return parsed.data;
  }

  function isCandidateDicom(file) {
    if (file.name.startsWith('.')) return false;
    const parts = relPathOf(file).replace(/\\/g, '/').split('/');
    for (let i = 0; i < parts.length - 1; i++) {
      if (C.SKIP_DIRS.has(parts[i]) || parts[i].startsWith('.')) return false;
    }
    const ext = fileExt(file.name);
    return !C.NON_DICOM_EXTS.has(ext);
  }

  function selectBestPair(rtssList, rtdoseList) {
    if (rtssList.length === 1 && rtdoseList.length === 1) {
      return { rtss: rtssList[0], rtdose: rtdoseList[0], warning: null };
    }
    let best = null;
    let bestScore = -1;
    for (let i = 0; i < rtssList.length; i++) {
      const r = rtssList[i];
      const rUid = C.getString(r.hdr, '00200052');
      for (let j = 0; j < rtdoseList.length; j++) {
        const d = rtdoseList[j];
        const dUid = C.getString(d.hdr, '00200052');
        const uidMatch = (rUid && dUid && rUid === dUid) ? 4 : 0;
        const sameDir = (dirOf(relPathOf(r.file)) === dirOf(relPathOf(d.file))) ? 1 : 0;
        const score = uidMatch + sameDir;
        if (score > bestScore) {
          bestScore = score;
          best = { rtss: r, rtdose: d };
        }
      }
    }
    return {
      rtss: best.rtss,
      rtdose: best.rtdose,
      warning: 'Multiple DICOM files found (RTSTRUCT=' + rtssList.length + ', RTDOSE=' + rtdoseList.length +
        '); selected ' + best.rtss.file.name + ' + ' + best.rtdose.file.name + '.',
    };
  }

  function selectBestRtplan(rtplanList, rtdoseDs) {
    if (!rtplanList.length) return { rtplan: null, warning: null };
    const refSeq = C.getSeq(rtdoseDs, '300c0002');
    const refUids = new Set(refSeq.map(function (r) { return C.getString(r, '00081155'); }).filter(Boolean));
    const doseFor = C.getString(rtdoseDs, '00200052');

    let best = null;
    let bestScore = -1;
    let bestSopMatch = false;
    for (let i = 0; i < rtplanList.length; i++) {
      const p = rtplanList[i];
      const sopUid = C.getString(p.hdr, '00080018');
      const pFor = C.getString(p.hdr, '00200052');
      const sopMatch = sopUid && refUids.has(sopUid);
      const forMatch = pFor && doseFor && pFor === doseFor;
      const score = (sopMatch ? 2 : 0) + (forMatch ? 1 : 0);
      if (score > bestScore) {
        bestScore = score;
        best = p;
        bestSopMatch = Boolean(sopMatch);
      }
    }
    const notes = [];
    if (rtplanList.length > 1) {
      notes.push('Multiple RTPLAN files found (' + rtplanList.length + '); selected ' + best.file.name + '.');
    }
    if (refUids.size > 0 && !bestSopMatch) {
      notes.push('RTPLAN UID does not match RTDOSE ReferencedRTPlanSequence (' + best.file.name + ').');
    }
    return { rtplan: best, warning: notes.length ? notes.join('; ') : null };
  }

  runBtn.addEventListener('click', async function () {
    showError('');
    const rxRaw = rxInput.value.trim();
    let defaultRx = null;
    if (rxRaw !== '') {
      defaultRx = Number(rxRaw);
      if (!Number.isFinite(defaultRx) || defaultRx <= 0) {
        showError('Default Rx must be a positive number (Gy).');
        return;
      }
    }

    runBtn.disabled = true;
    downloadBtn.classList.add('hidden');
    downloadCsvBtn.classList.add('hidden');
    progressWrap.style.display = 'block';
    progressFill.style.width = '5%';
    progressText.textContent = 'Reading configuration files...';
    const logs = [];

    try {
      const voiMap = C.parseVoiMap(await state.voiMapFile.text());
      const oarRequests = C.parseDxVx(await state.dxVxFile.text());
      const targetRequests = state.targetFile ? C.parseTargetSpec(await state.targetFile.text()) : [];

      logs.push('OAR file: ' + state.dxVxFile.name);
      logs.push('VOI_map file: ' + state.voiMapFile.name);
      logs.push('Target file: ' + (state.targetFile ? state.targetFile.name : '(none - OAR only)'));
      if (targetRequests.length && defaultRx === null && targetRequests.some(function (t) { return t.rxGy === null; })) {
        logs.push('[WARNING] No Default Rx set; targets without "=Rx" will have blank V95%, V107%, and CI.');
      }

      // Scan candidate DICOM headers (fast 64 KB peeks)
      const candidates = state.allFiles.filter(isCandidateDicom);
      const byFolder = new Map();
      progressText.textContent = 'Scanning ' + candidates.length + ' candidate file(s) for DICOM modalities...';

      for (let i = 0; i < candidates.length; i++) {
        const f = candidates[i];
        try {
          const hdr = await peekDicomHeader(f);
          const mod = C.getString(hdr, '00080060').toUpperCase();
          if (mod === 'RTSTRUCT' || mod === 'RTDOSE' || mod === 'RTPLAN') {
            const d = dirOf(relPathOf(f));
            if (!byFolder.has(d)) byFolder.set(d, { RTSTRUCT: [], RTDOSE: [], RTPLAN: [] });
            byFolder.get(d)[mod].push({ file: f, hdr });
          }
        } catch (_e) {
          // Ignore non-DICOM files
        }
        if (i % 15 === 0) {
          progressFill.style.width = Math.round(5 + 25 * (i / Math.max(1, candidates.length))) + '%';
          await new Promise(function (r) { setTimeout(r, 0); });
        }
      }

      const patientDirs = Array.from(byFolder.keys())
        .filter(function (d) {
          const g = byFolder.get(d);
          return g.RTSTRUCT.length > 0 || g.RTDOSE.length > 0;
        })
        .sort(C.naturalCompare);

      if (!patientDirs.length) {
        throw new Error('No patient folders containing RTSTRUCT/RTDOSE DICOM files were found.');
      }

      logs.push('Found ' + patientDirs.length + ' patient folder(s).\n');

      const oarHeaders = C.buildOarHeaders(oarRequests);
      const tgtMeta = targetRequests.length ? C.buildTargetHeaders(targetRequests) : null;
      const targetHeaders = tgtMeta ? tgtMeta.headers : null;
      const targetIndexCols = tgtMeta ? tgtMeta.indexCols : new Set();

      const oarRows = [];
      const targetRows = [];
      const planRows = [];
      let anyPlan = false;
      const logHeaders = [
        'Patient_Folder', 'Patient_Name', 'Patient_ID',
        'RTSTRUCT_File', 'RTDOSE_File', 'RTPLAN_File', 'Status',
        'OAR_Matches', 'OAR_Missing', 'Target_Matches', 'Target_Missing',
        'Rx_Used', 'Body_ROI', 'DVH_Source', 'Notes',
      ];
      const logRows = [];

      let okCount = 0;
      let errCount = 0;

      for (let idx = 0; idx < patientDirs.length; idx++) {
        const pDir = patientDirs[idx];
        const relLabel = state.parentRootName && pDir.startsWith(state.parentRootName + '/')
          ? pDir.slice(state.parentRootName.length + 1)
          : (pDir || state.parentRootName);
        progressFill.style.width = Math.round(30 + 68 * (idx / patientDirs.length)) + '%';
        progressText.textContent = 'Processing [' + (idx + 1) + '/' + patientDirs.length + '] ' + relLabel + '...';
        await new Promise(function (r) { setTimeout(r, 0); });

        const group = byFolder.get(pDir);
        logs.push('[' + (idx + 1) + '/' + patientDirs.length + '] ' + relLabel);

        try {
          if (!group.RTSTRUCT.length || !group.RTDOSE.length) {
            const miss = [];
            if (!group.RTSTRUCT.length) miss.push('RTSTRUCT');
            if (!group.RTDOSE.length) miss.push('RTDOSE');
            throw new Error('Missing ' + miss.join(', ') + ' DICOM file(s).');
          }

          const pairSel = selectBestPair(group.RTSTRUCT, group.RTDOSE);
          const rtssDs = await readDicomStopBeforePixels(pairSel.rtss.file);
          const rtdoseDs = await readDicomStopBeforePixels(pairSel.rtdose.file);
          const planSel = selectBestRtplan(group.RTPLAN, rtdoseDs);

          const patientName = (C.getString(rtssDs, '00100010') || C.getString(rtdoseDs, '00100010')).replace(/\^/g, ' ').trim();
          const patientId = (C.getString(rtssDs, '00100020') || C.getString(rtdoseDs, '00100020')).trim();
          const roiInfo = C.extractRoiInfo(rtssDs);
          const dvhs = C.parseEmbeddedDvh(rtdoseDs);

          const notes = [];
          if (pairSel.warning) notes.push(pairSel.warning);
          if (planSel.warning) notes.push(planSel.warning);

          const sources = new Set();
          const oarRow = [patientName, patientId];
          const oarMatches = [];
          const oarMissing = [];

          logs.push('  Patient: ' + patientName + ' (ID: ' + patientId + ') | DVHs: ' + Object.keys(dvhs).length);

          for (let i = 0; i < oarRequests.length; i++) {
            const req = oarRequests[i];
            const m = C.matchRoi(req.voiName, roiInfo.roiNames, voiMap);
            if (m.roiNum === null) {
              oarMissing.push(req.voiName);
              logs.push('    OAR "' + req.voiName + '" -> NOT FOUND (blank)');
              for (let j = 0; j < req.metrics.length; j++) oarRow.push(null);
              continue;
            }
            if (m.ambiguous) {
              notes.push('Multiple RTSS ROIs matched ' + req.voiName + '; used ' + m.roiName);
            }
            const dvh = dvhs[m.roiNum];
            if (!dvh) {
              oarMissing.push(req.voiName);
              notes.push('No embedded DVH for ' + m.roiName + ' (Pure JS mode requires embedded DVHSequence).');
              logs.push('    OAR "' + req.voiName + '" -> [' + m.roiNum + '] ' + m.roiName + ' (NO embedded DVH)');
              for (let j = 0; j < req.metrics.length; j++) oarRow.push(null);
              continue;
            }
            sources.add(dvh.source);
            oarMatches.push(req.voiName + '->' + m.roiName);
            for (let j = 0; j < req.metrics.length; j++) {
              const res = C.computeOarMetric(dvh, req.metrics[j]);
              oarRow.push(C.roundTo(res.value, 4));
            }
          }
          oarRows.push(oarRow);

          const targetMatches = [];
          const targetMissing = [];
          const rxNotes = [];
          let bodyLabel = '';

          if (targetRequests.length) {
            const tRow = [patientName, patientId];
            const body = C.findBodyRoi(roiInfo.roiNames, roiInfo.roiTypes);
            const bodyDvh = body.roiNum !== null ? (dvhs[body.roiNum] || null) : null;
            if (bodyDvh) {
              bodyLabel = '[' + body.roiNum + '] ' + body.roiName;
              sources.add(bodyDvh.source);
            } else if (body.roiNum !== null) {
              notes.push('Body ROI ' + body.roiName + ' has no embedded DVH.');
            }

            for (let i = 0; i < targetRequests.length; i++) {
              const req = targetRequests[i];
              const rxGy = req.rxGy !== null ? req.rxGy : defaultRx;
              rxNotes.push(req.voiName + '=' + (rxGy !== null ? rxGy + 'Gy' : 'N/A'));
              const m = C.matchRoi(req.voiName, roiInfo.roiNames, voiMap);
              if (m.roiNum === null) {
                targetMissing.push(req.voiName);
                logs.push('    Target "' + req.voiName + '" -> NOT FOUND (blank)');
                for (let j = 0; j < req.metrics.length; j++) tRow.push(null);
                continue;
              }
              const dvh = dvhs[m.roiNum];
              if (!dvh) {
                targetMissing.push(req.voiName);
                notes.push('No embedded DVH for ' + m.roiName);
                for (let j = 0; j < req.metrics.length; j++) tRow.push(null);
                continue;
              }
              sources.add(dvh.source);
              targetMatches.push(req.voiName + '->' + m.roiName);
              for (let j = 0; j < req.metrics.length; j++) {
                const res = C.computeTargetMetric(dvh, req.metrics[j], rxGy, bodyDvh);
                if (res.note) notes.push(req.voiName + '.' + req.metrics[j] + ': ' + res.note);
                tRow.push(C.roundTo(res.value, 4));
              }
            }
            targetRows.push(tRow);
          }

          let planRow = [patientName, patientId].concat(new Array(C.PLAN_HEADERS.length - 2).fill(null));
          if (planSel.rtplan) {
            try {
              const planBuf = await planSel.rtplan.file.arrayBuffer();
              const planDs = C.parseDicom(planBuf, { stopBeforeTag: '7fe00010', skipLargeTags: true }).data;
              const extracted = C.extractRtplanMetrics(planDs);
              anyPlan = true;
              planRow = [patientName, patientId].concat(
                C.PLAN_HEADERS.slice(2).map(function (k) { return extracted.info[k]; })
              );
              for (let k = 0; k < extracted.notes.length; k++) notes.push(extracted.notes[k]);
              logs.push('    Plan: ' + extracted.info['Plan_Label'] + ' | ' + extracted.info['Technique'] +
                ' | Rx=' + extracted.info['Prescription_Dose (Gy)'] + ' Gy | BOT=' + extracted.info['Total_BOT (s)'] + ' s');
            } catch (pErr) {
              notes.push('RTPLAN error: ' + pErr.message);
              logs.push('    [WARNING] RTPLAN parse failed: ' + pErr.message);
            }
          }
          planRows.push(planRow);

          const missParts = [];
          if (oarMissing.length) missParts.push('OAR: ' + oarMissing.join(', '));
          if (targetMissing.length) missParts.push('Target: ' + targetMissing.join(', '));
          const status = missParts.length ? ('OK (missing ' + missParts.join('; ') + ')') : 'OK';

          if (planSel.warning) logs.push('    [WARNING] ' + planSel.warning);

          logRows.push([
            relLabel, patientName, patientId,
            pairSel.rtss.file.name, pairSel.rtdose.file.name,
            planSel.rtplan ? planSel.rtplan.file.name : '',
            status,
            oarMatches.join('; '), oarMissing.join('; '),
            targetMatches.join('; '), targetMissing.join('; '),
            rxNotes.join('; '), bodyLabel, Array.from(sources).sort().join('; '),
            Array.from(new Set(notes)).join('; '),
          ]);
          okCount++;
        } catch (err) {
          errCount++;
          logs.push('  [ERROR] Skipped: ' + err.message);
          logRows.push([relLabel, '', '', '', '', '', 'ERROR: ' + err.message, '', '', '', '', '', '', '', '']);
        }
      }

      progressFill.style.width = '100%';
      progressText.textContent = 'Done: ' + okCount + '/' + patientDirs.length + ' succeeded, ' + errCount + ' failed/skipped.';

      const sheets = [{ name: 'OAR', headers: oarHeaders, rows: oarRows, numStartCol: 3, indexCols: new Set() }];
      if (targetHeaders) {
        sheets.push({ name: 'Target', headers: targetHeaders, rows: targetRows, numStartCol: 3, indexCols: targetIndexCols });
      }
      if (anyPlan) {
        sheets.push({
          name: 'Plan',
          headers: C.PLAN_HEADERS,
          rows: planRows,
          numStartCol: 5,
          indexCols: new Set(),
          colFormats: {
            Number_of_Fractions: '0',
            Pitch: '0.000',
            Total_MF: '0.000',
            Approx_MU: '0.0',
          },
        });
      }
      sheets.push({ name: 'Batch_Log', headers: logHeaders, rows: logRows, numStartCol: 999, indexCols: new Set() });

      state.result = { sheets, okCount, totalCount: patientDirs.length, errCount };
      state.activeSheet = 'OAR';

      resultsSummary.textContent = okCount + '/' + patientDirs.length + ' patient(s) extracted' +
        (errCount ? ' · ' + errCount + ' skipped' : '');
      logBox.textContent = logs.join('\n');
      resultsCard.classList.remove('hidden');
      downloadBtn.classList.remove('hidden');
      downloadCsvBtn.classList.remove('hidden');
      renderTabs();
      renderPreview();
    } catch (err) {
      showError('Error: ' + err.message);
      progressText.textContent = 'Failed.';
    } finally {
      runBtn.disabled = false;
    }
  });

  function renderTabs() {
    tabsEl.innerHTML = '';
    const sheets = state.result.sheets;
    for (let i = 0; i < sheets.length; i++) {
      const sh = sheets[i];
      const btn = document.createElement('button');
      btn.className = 'tab-btn' + (sh.name === state.activeSheet ? ' active' : '');
      btn.textContent = sh.name + ' (' + sh.rows.length + ')';
      btn.addEventListener('click', function () {
        state.activeSheet = sh.name;
        renderTabs();
        renderPreview();
      });
      tabsEl.appendChild(btn);
    }
  }

  function formatDisplay(val, colName, colIdx1, sh) {
    if (val === null || val === undefined || val === '') return '';
    if (typeof val === 'number') {
      if (sh.colFormats && sh.colFormats[colName] === '0') return String(Math.round(val));
      if (sh.colFormats && sh.colFormats[colName] === '0.0') return val.toFixed(1);
      if (sh.colFormats && sh.colFormats[colName] === '0.000') return val.toFixed(3);
      if (sh.indexCols && sh.indexCols.has(colIdx1)) return val.toFixed(3);
      return val.toFixed(2);
    }
    return String(val);
  }

  function renderPreview() {
    const sh = state.result.sheets.find(function (s) { return s.name === state.activeSheet; });
    if (!sh) return;
    const thead = '<thead><tr>' + sh.headers.map(function (h) {
      return '<th>' + escapeHtml(h) + '</th>';
    }).join('') + '</tr></thead>';
    const tbody = '<tbody>' + sh.rows.map(function (row) {
      return '<tr>' + sh.headers.map(function (h, i) {
        const val = row[i];
        const cls = typeof val === 'number' ? ' class="num"' : '';
        return '<td' + cls + '>' + escapeHtml(formatDisplay(val, h, i + 1, sh)) + '</td>';
      }).join('') + '</tr>';
    }).join('') + '</tbody>';
    previewTable.innerHTML = thead + tbody;
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  downloadBtn.addEventListener('click', async function () {
    if (!state.result) return;
    if (typeof window.ExcelJS === 'undefined') {
      showError('ExcelJS library could not load from CDN. You can use "Download CSV (current tab)" instead.');
      return;
    }
    const wb = new window.ExcelJS.Workbook();
    for (let s = 0; s < state.result.sheets.length; s++) {
      const sh = state.result.sheets[s];
      const ws = wb.addWorksheet(sh.name);
      ws.addRow(sh.headers);
      for (let r = 0; r < sh.rows.length; r++) {
        ws.addRow(sh.rows[r]);
      }

      // Header styling
      const headerRow = ws.getRow(1);
      headerRow.eachCell(function (cell) {
        cell.font = { bold: true };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
        cell.alignment = { horizontal: 'center', vertical: 'center', wrapText: true };
      });

      // Number formatting
      for (let r = 2; r <= sh.rows.length + 1; r++) {
        for (let c = sh.numStartCol; c <= sh.headers.length; c++) {
          const cell = ws.getCell(r, c);
          if (typeof cell.value === 'number') {
            const h = sh.headers[c - 1];
            if (sh.colFormats && sh.colFormats[h]) {
              cell.numFmt = sh.colFormats[h];
            } else if (sh.indexCols && sh.indexCols.has(c)) {
              cell.numFmt = '0.000';
            } else {
              cell.numFmt = '0.00';
            }
            cell.alignment = { horizontal: 'right' };
          }
        }
      }

      // Freeze panes & auto-filter
      ws.views = [{ state: 'frozen', xSplit: sh.name === 'Batch_Log' ? 1 : 2, ySplit: 1 }];
      ws.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: Math.max(1, sh.rows.length + 1), column: sh.headers.length },
      };

      // Auto column widths
      for (let c = 1; c <= sh.headers.length; c++) {
        let maxLen = String(sh.headers[c - 1] || '').length;
        for (let r = 0; r < sh.rows.length; r++) {
          const v = sh.rows[r][c - 1];
          if (v !== null && v !== undefined) {
            maxLen = Math.max(maxLen, String(v).length);
          }
        }
        ws.getColumn(c).width = Math.min(Math.max(maxLen + 3, 14), 40);
      }
    }

    const buf = await wb.xlsx.writeBuffer();
    const blob = new Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'DX_VX_batch_output.xlsx';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  });

  downloadCsvBtn.addEventListener('click', function () {
    if (!state.result) return;
    const sh = state.result.sheets.find(function (s) { return s.name === state.activeSheet; });
    if (!sh) return;
    const csvCell = function (v) {
      if (v === null || v === undefined) return '';
      const s = String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [sh.headers.map(csvCell).join(',')];
    for (let i = 0; i < sh.rows.length; i++) {
      lines.push(sh.rows[i].map(csvCell).join(','));
    }
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sh.name + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  });
})();
