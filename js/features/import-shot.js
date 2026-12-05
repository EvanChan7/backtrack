/* ============================================================
   features/import-shot.js — 从截图批量识别录入
   ------------------------------------------------------------
   交互照着电商 App 的「拍照搜同款」来：
     录入弹窗 → 输入框右边的扫描按钮 → 选图（相册 / 拍照）
     → 面板里逐行列出识别结果 → 勾选 → 一次性加入当前分组的那一天。

   为什么只识别「代码」：
     截图里的股票名是中文，端上做中文 OCR 需要几十 MB 模型且准确率不稳；
     而 6 位代码是纯数字，用 tesseract 的数字白名单识别准确率很高，
     名字再拿代码去行情接口换 —— 两边都对得上，才允许入组。

   识别 → 过滤 → 去重 → 补名称 → 确认，全程不写库，
   用户点「添加」之前一个字都不会落盘。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var store = BT.store;

    var LIB_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
    /* 分辨率策略 —— 这是识别率的第一杀手。
       手机截图普遍是 1080–1200 宽、代码字号只有 12–13px；
       原先统一缩到 1600，等于把本来就不大的字形再压 30%，
       「605488」会认成「605438」这种一位之差（而且它还是个合法号段，
       光靠号段校验挡不住）。现在的规则是：
         · 超过 2400 才缩（再大提不出更多细节，只是白烧 CPU）
         · 小于 1800 主动放大（笔画够粗，tesseract 才分得清 6 和 5）
         · 中间尺寸保持原生 —— 不重采样就不会糊 */
    var MAX_SIDE = 2400;
    var MIN_SIDE = 1800;

    var modal = null;
    var bound = false;
    var worker = null;
    var libPromise = null;
    var rows = [];                // { code, name, secid, verified, dup, checked }
    var targetDate = '';
    var busy = false;
    var resolving = false;      // 正在拿代码换股票名

    function el(id) { return util.el(id); }

    /* ---------------- 引擎 ---------------- */
    function ensureLib() {
        if (window.Tesseract) return Promise.resolve();
        if (libPromise) return libPromise;

        libPromise = new Promise(function (resolve, reject) {
            var script = document.createElement('script');
            script.src = LIB_URL;
            script.async = true;
            script.onload = function () {
                window.Tesseract ? resolve() : reject(new Error('识别引擎加载失败'));
            };
            script.onerror = function () { reject(new Error('识别引擎加载失败，请检查网络')); };
            document.head.appendChild(script);
        }).catch(function (error) {
            libPromise = null;      // 失败不缓存，下次点还能再试
            throw error;
        });

        return libPromise;
    }

    function ensureWorker(onProgress) {
        if (worker) return Promise.resolve(worker);

        return ensureLib().then(function () {
            return window.Tesseract.createWorker('eng', 1, {
                logger: function (message) {
                    if (!onProgress) return;
                    if (message.status === 'recognizing text') {
                        onProgress('正在识别文字 ' + Math.round((message.progress || 0) * 100) + '%');
                    } else if (message.status === 'loading language traineddata') {
                        onProgress('正在下载识别模型（首次约 5 MB）');
                    } else if (message.status === 'loading tesseract core') {
                        onProgress('正在加载识别引擎');
                    }
                }
            });
        }).then(function (instance) {
            /* 只认数字 + 稀疏文本模式（PSM 11）：
               截图里代码、价格、日期混在一堆，行列结构不可靠，
               「稀疏文字」能把这三种东西各自成块地找出来 */
            return instance.setParameters({
                tessedit_char_whitelist: '0123456789',
                tessedit_pageseg_mode: '11'
            }).then(function () {
                worker = instance;
                return worker;
            });
        });
    }

    /* ---------------- 图片 → 画布 ---------------- */
    function loadImage(file) {
        return new Promise(function (resolve, reject) {
            var url = URL.createObjectURL(file);
            var img = new Image();
            img.onload = function () { resolve({ img: img, url: url }); };
            img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('这张图片打不开')); };
            img.src = url;
        });
    }

    function planScale(width, height) {
        var longest = Math.max(width, height);
        if (longest > MAX_SIDE) return MAX_SIDE / longest;
        if (longest < MIN_SIDE) return Math.min(2.5, MIN_SIDE / longest);
        return 1;
    }

    /**
     * 图片 → 画布。
     * mode = 'gray'   灰度 + 提对比（默认，保留抗锯齿边缘，tesseract 最擅长）
     * mode = 'binary' 自适应阈值二值化（深底红绿字、彩色高亮行更稳）
     */
    function toCanvas(img, mode) {
        var scale = planScale(img.naturalWidth, img.naturalHeight);

        var canvas = document.createElement('canvas');
        canvas.width = Math.round(img.naturalWidth * scale);
        canvas.height = Math.round(img.naturalHeight * scale);

        var ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        /* 灰度 + 提对比：代码是灰字、涨跌是红绿字，去色后数字之间的
           对比反而更干净，识别率明显高于原图直送 */
        ctx.filter = 'grayscale(1) contrast(1.3)';
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        ctx.filter = 'none';

        if (mode === 'binary') binarize(canvas);
        return canvas;
    }

    /**
     * Otsu 阈值二值化，并把结果统一成「浅底深字」。
     * 行情截图大多是深底浅字，tesseract 对这种反相文字的版面分析会变差；
     * 二值化 + 反相之后，红/绿/黄/白四种字色都被抹平成同一种笔画。
     */
    function binarize(canvas) {
        var ctx = canvas.getContext('2d');
        var width = canvas.width;
        var height = canvas.height;
        var image = ctx.getImageData(0, 0, width, height);
        var data = image.data;
        var total = width * height;

        var hist = new Float64Array(256);
        for (var i = 0; i < data.length; i += 4) {
            hist[(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0]++;
        }

        var sum = 0;
        for (var t = 0; t < 256; t++) sum += t * hist[t];

        var sumB = 0, weightB = 0, best = 0, threshold = 128;
        for (var v = 0; v < 256; v++) {
            weightB += hist[v];
            if (!weightB) continue;
            var weightF = total - weightB;
            if (!weightF) break;
            sumB += v * hist[v];
            var meanB = sumB / weightB;
            var meanF = (sum - sumB) / weightF;
            var between = weightB * weightF * (meanB - meanF) * (meanB - meanF);
            if (between > best) { best = between; threshold = v; }
        }

        /* 暗像素占多数 → 深底浅字，笔画是「比背景亮」的那一群 */
        var dark = 0;
        for (var q = 0; q < 60; q++) dark += hist[q];
        var darkBg = dark > total * 0.3;

        for (var j = 0; j < data.length; j += 4) {
            var lum = 0.299 * data[j] + 0.587 * data[j + 1] + 0.114 * data[j + 2];
            var isInk = darkBg ? lum > threshold : lum < threshold;
            var shade = isInk ? 0 : 255;
            data[j] = data[j + 1] = data[j + 2] = shade;
            data[j + 3] = 255;
        }

        ctx.putImageData(image, 0, 0);
    }

    /* ---------------- 代码提取 ----------------
       只留 A 股代码：6 位、且前缀落在真实号段里。
       日期（20261203）、涨跌幅（537）、价格（19.15）都会被这一步挡掉。 */
    function isAShare(code) {
        return /^(60[013]|605|688|689|000|001|002|003|300|301|43\d|83\d|87\d|92\d)\d{3}$/.test(code);
    }

    /** 从一串被粘连的数字里取出第一个像股票代码的 6 位窗口 */
    function firstAShareIn(run) {
        if (!run || run.length < 6) return null;
        for (var i = 0; i + 6 <= run.length; i++) {
            var code = run.slice(i, i + 6);
            if (isAShare(code)) return code;
        }
        return null;
    }

    function extractCodes(text) {
        var found = [];
        var seen = Object.create(null);

        String(text || '').split(/[^\d]+/).forEach(function (run) {
            var code = firstAShareIn(run);
            if (!code || seen[code]) return;
            seen[code] = true;
            found.push(code);
        });

        return found;
    }

    /* tesseract v5 把词框放在 tsv 里；v4 是 data.words。
       两种都兼容，拿不到词框就退回纯文本提取（顺序会随机一点，但不会漏）。 */
    function wordsOf(data) {
        if (!data) return [];

        if (Array.isArray(data.words) && data.words.length) {
            return data.words.map(function (word) {
                return { text: word.text || '', left: word.bbox ? word.bbox.x0 : 0, top: word.bbox ? word.bbox.y0 : 0 };
            });
        }

        if (typeof data.tsv === 'string') {
            var words = [];
            data.tsv.split('\n').forEach(function (line) {
                var cells = line.split('\t');
                if (cells.length < 12 || cells[0] !== '5') return;   // level 5 = word
                words.push({ text: cells[11] || '', left: Number(cells[6]) || 0, top: Number(cells[7]) || 0 });
            });
            return words;
        }

        return [];
    }

    /**
     * 剪掉「不在一列上」的孤立数字。
     * 截图的表头、页脚里常常有 `…使用500个数据…` 这种长串，滑窗口能滑出
     * 一个合法号段（「5001017」→「001017」），它其实只是个统计数。
     * 判据很简单：真的股票代码一定和别的代码排在同一列（x 对齐），
     * 只出现一次的孤立 x 位置基本就是噪声。
     * 两列并排的卡片列表会形成两个簇，都不止 1 个，不会被误杀。
     */
    function pruneOutliers(items, width) {
        if (items.length < 3) return items;

        var tol = Math.max(18, width * 0.015);
        var groups = [];

        items.forEach(function (item) {
            for (var i = 0; i < groups.length; i++) {
                if (Math.abs(item.left - groups[i].left) <= tol) {
                    groups[i].members.push(item);
                    return;
                }
            }
            groups.push({ left: item.left, members: [item] });
        });

        var kept = groups.filter(function (group) { return group.members.length >= 2; });
        if (!kept.length || kept.length === groups.length) return items;

        var out = [];
        kept.forEach(function (group) { out = out.concat(group.members); });
        return out;
    }

    /**
     * 识别结果 → 代码列表。
     * 有词框时按「先上后下、再左后右」排序，列表顺序和截图里的行序一致
     * （用户扫一眼就能对上，不用在十几行里找哪只是哪只）。
     */
    function collectCodes(data, canvasWidth) {
        var items = [];

        wordsOf(data).forEach(function (word) {
            var code = firstAShareIn(String(word.text || '').replace(/[^\d]/g, ''));
            if (code) items.push({ code: code, left: word.left, top: word.top });
        });

        if (!items.length) return extractCodes(data && data.text);

        items = pruneOutliers(items, canvasWidth || 0);
        items.sort(function (a, b) { return a.top - b.top || a.left - b.left; });

        var seen = Object.create(null);
        var out = [];
        items.forEach(function (item) {
            if (seen[item.code]) return;
            seen[item.code] = true;
            out.push(item.code);
        });
        return out;
    }

    /* ---------------- 面板 ---------------- */
    function setStatus(text, tone) {
        var box = el('importStatus');
        if (!box) return;
        box.textContent = text || '';
        box.hidden = !text;
        box.className = 'import-status' + (tone ? ' is-' + tone : '');
    }

    function openSheet() {
        if (!modal) modal = el('importModal');
        modal.classList.add('active');
    }

    function closeSheet() {
        if (modal) modal.classList.remove('active');
    }

    function renderList() {
        var list = el('importList');
        var confirm = el('importConfirm');
        if (!list) return;

        if (!rows.length) {
            list.innerHTML = '<div class="import-empty">没有从这张图里认出股票代码。<br>'
                + '换一张更清晰的持仓 / 自选列表截图再试，或直接手动输入。</div>';
            if (confirm) { confirm.disabled = true; confirm.textContent = '没有可添加的标的'; }
            return;
        }

        list.innerHTML = rows.map(function (row, index) {
            var disabled = row.dup || !row.name;
            /* 名称是「拿代码去行情接口换」，不是识别出来的：
               还在路上时说「核对中」，别让它看起来像 OCR 没认出来 */
            var label = row.loading ? '核对中…' : (row.name || '未找到');
            var tag = '';
            if (row.dup) tag = '<span class="import-tag">已在组内</span>';
            else if (!row.loading && !row.name) tag = '<span class="import-tag is-warn">未找到</span>';
            else if (!row.loading && !row.verified) tag = '<span class="import-tag is-warn">未校验</span>';

            return '<label class="import-row' + (disabled ? ' is-disabled' : '') + '">'
                + '<input type="checkbox" class="import-check" data-index="' + index + '"'
                + (row.checked && !disabled ? ' checked' : '') + (disabled ? ' disabled' : '') + '>'
                + '<span class="import-main">'
                + '<span class="import-name">' + util.escapeHTML(label) + '</span>'
                + '<span class="import-code">' + util.escapeHTML(row.code) + '</span>'
                + '</span>'
                + tag
                + '</label>';
        }).join('');

        updateConfirm();
        setStatus('');
    }

    /** 只刷新底部按钮的文案与可用状态，不动列表 --- 勾选时整表重绘会丢焦点 */
    function updateConfirm() {
        var confirm = el('importConfirm');
        if (!confirm) return;

        var picked = rows.filter(function (row) { return row.checked && !row.dup && row.name; }).length;
        var usable = rows.filter(function (row) { return !row.dup && row.name; }).length;

        confirm.disabled = !picked;
        /* 名称还没回来时别说「都已在组内」—— 那会让人以为一只都加不了 */
        if (resolving && !picked) confirm.textContent = '正在核对名称…';
        else if (picked) confirm.textContent = '添加 ' + picked + ' 只';
        else if (!rows.length) confirm.textContent = '没有可添加的标的';
        /* 全是重复项时不该再催「请选择」—— 根本没得选 */
        else if (!usable) confirm.textContent = '这些都已在本组';
        else confirm.textContent = '请选择要添加的标的';
    }

    function reset(date) {
        rows = [];
        resolving = false;
        targetDate = date || '';
        var sub = el('importSub');
        if (sub) sub.textContent = targetDate + ' · 正在读取截图…';
        var list = el('importList');
        if (list) list.innerHTML = '';
        var confirm = el('importConfirm');
        if (confirm) { confirm.disabled = true; confirm.textContent = '识别中…'; }
    }

    /* ---------------- 主流程 ---------------- */
    function recognize(file, date) {
        if (busy) return;
        busy = true;
        reset(date);
        openSheet();
        setStatus('正在读取截图…');

        loadImage(file).then(function (loaded) {
            return ensureWorker(setStatus).then(function (instance) {
                setStatus('正在识别文字…');

                /* 第一遍：灰度 + 原生分辨率。大多数截图这一遍就能全部认出来 */
                var grayCanvas = toCanvas(loaded.img, 'gray');
                return instance.recognize(grayCanvas, {}, { text: true, tsv: true })
                    .then(function (result) {
                        var codes = collectCodes(result.data, grayCanvas.width);
                        if (codes.length) return codes;

                        /* 第二遍：二值化。深底彩色字、整行高亮、带半透明蒙层的截图，
                           灰度那遍经常一个都出不来，二值化能把笔画重新拉齐 */
                        setStatus('换一种方式再认一次…');
                        var binaryCanvas = toCanvas(loaded.img, 'binary');
                        return instance.recognize(binaryCanvas, {}, { text: true, tsv: true })
                            .then(function (second) { return collectCodes(second.data, binaryCanvas.width); });
                    })
                    .then(function (codes) {
                        URL.revokeObjectURL(loaded.url);
                        return codes;
                    });
            });
        }).then(function (codes) {
            var sub = el('importSub');

            if (!codes.length) {
                if (sub) sub.textContent = targetDate + ' · 没认出代码';
                rows = [];
                renderList();
                return;
            }

            rows = codes.map(function (code) {
                return {
                    code: code,
                    name: '',
                    secid: '',
                    verified: false,
                    loading: true,
                    dup: store.hasDuplicate(targetDate, code, ''),
                    checked: true
                };
            });
            if (sub) sub.textContent = targetDate + ' · 认出 ' + codes.length + ' 只，正在补全名称…';
            resolving = true;
            renderList();
            setStatus('正在核对股票名称…');

            /* 逐个换名字：market 层自己串行限速，这里只要按顺序发就行 */
            return rows.reduce(function (chain, row) {
                return chain.then(function () {
                    if (!BT.market) return null;
                    return BT.market.resolve(row.code).then(function (info) {
                        row.name = info.name;
                        row.secid = info.secid;
                        row.verified = !!info.verified;
                        row.dup = store.hasDuplicate(targetDate, row.code, row.name);
                    }, function () {
                        row.name = '';
                        row.checked = false;
                    }).then(function () {
                        row.loading = false;
                        renderList();
                    });
                });
            }, Promise.resolve()).then(function () {
                resolving = false;
                updateConfirm();
                var ok = rows.filter(function (row) { return row.name && !row.dup; }).length;
                if (sub) {
                    sub.textContent = targetDate + ' · 认出 ' + rows.length + ' 只'
                        + (ok ? '，可添加 ' + ok + ' 只' : '，但没有可添加的');
                }
                setStatus('');
            });
        }).catch(function (error) {
            resolving = false;
            setStatus(error && error.message ? error.message : '识别失败，请重试', 'error');
            rows = [];
            var list = el('importList');
            if (list) list.innerHTML = '<div class="import-empty">识别没有成功。'
                + '首次使用需要联网下载识别模型；也可以先手动输入一两只。</div>';
            var confirm = el('importConfirm');
            if (confirm) { confirm.disabled = true; confirm.textContent = '重试'; }
        }).then(function () {
            busy = false;
        });

    }

    function confirmAdd() {
        var picked = rows.filter(function (row) { return row.checked && !row.dup && row.name; });
        if (!picked.length) { util.showToast('先勾选要添加的标的'); return; }
        if (!targetDate) { util.showToast('缺少推荐日期'); return; }

        var groupId = store.activeGroupId();
        var added = [];

        picked.forEach(function (row) {
            var stock = {
                id: util.makeId(),
                name: row.name,
                code: row.code,
                secid: row.secid,
                recDate: targetDate,
                track: [],
                syncState: 'loading',
                pendingMarketData: true
            };
            store.addStock(targetDate, stock, groupId);
            added.push(stock);
        });

        store.setSelectedDate(targetDate);
        store.persist(false);

        closeSheet();
        if (BT.addStock) BT.addStock.close();
        if (BT.app) BT.app.render({ scrollActive: true });
        util.showToast('已添加 ' + added.length + ' 只，正在同步行情…');

        /* 逐只补行情：market 层串行，列表只替换对应行 */
        added.reduce(function (chain, stock) {
            return chain.then(function () {
                return BT.market.ensureSeries(stock).then(function () {
                    if (BT.feed) BT.feed.updateRow(stock);
                }, function () {
                    if (BT.feed) BT.feed.updateRow(stock);
                });
            });
        }, Promise.resolve());
    }

    /* ---------------- 绑定 ---------------- */
    function pickFile(date) {
        var input = el('scanFile');
        if (!input) return;
        input.value = '';
        input.dataset.date = date || '';
        input.click();
    }

    function bindEvents() {
        if (bound) return;
        bound = true;
        modal = el('importModal');

        el('scanFile').addEventListener('change', function () {
            var file = this.files && this.files[0];
            var date = this.dataset.date || store.state.selectedDate || util.todayISO();
            if (!file) return;
            recognize(file, date);
        });

        el('scanBtn').addEventListener('click', function () {
            pickFile(el('inputDate').value);
        });

        el('importConfirm').addEventListener('click', confirmAdd);

        el('importRetry').addEventListener('click', function () {
            closeSheet();
            pickFile(targetDate || el('inputDate').value);
        });

        el('importList').addEventListener('change', function (event) {
            var box = event.target.closest('.import-check');
            if (!box) return;
            var row = rows[Number(box.dataset.index)];
            if (row) row.checked = box.checked;
            updateConfirm();
        });

        modal.addEventListener('click', function (event) {
            if (event.target === modal) closeSheet();
        });
    }

    BT.importShot = {
        bindEvents: bindEvents,
        recognize: recognize,
        extractCodes: extractCodes,
        collectCodes: collectCodes,
        isAShare: isAShare,
        close: closeSheet
    };
})(window.BT);
