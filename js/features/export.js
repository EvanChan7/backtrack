/* ============================================================
   features/export.js — 导出全部数据
   ------------------------------------------------------------
   两个去处，问一句再走：

   1) 分析报告（.md）— 丢给 AI 横向比较「哪个分组（= 哪个选股指标）表现更好」。
      所以它不是 JSON 也不是 CSV，而是 Markdown：
        · 顶上一张分组横向对比表 —— AI 第一眼就能回答「哪个指标好」
        · 中间每个分组一张个股汇总表
        · 底下每只标的的逐日四价（相对前收），用来挖形态与节奏
      分组名 = 指标名，文件里原样保留，不做任何改名。

   2) 数据备份（.json）— 换手机 / 换浏览器用的整份数据，
      由 features/importer.js 原样恢复。行情也一起带走，导入后不用重新拉。

   交付方式：优先系统分享面板（iOS 上直接出现「微信」），
   不支持时退回下载，文件存到本机。
   ============================================================ */
(function (BT) {
    'use strict';

    var util = BT.util;
    var quote = BT.quote;
    var store = BT.store;

    function pct(value) {
        if (!util.isNum(value)) return '—';
        var n = Number(value);
        return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
    }

    /** 表格单元格里不能出现竖线，否则整张表会错列 */
    function cell(value) {
        return String(value === null || value === undefined ? '' : value).replace(/\|/g, '／');
    }

    function pad(n) { return n < 10 ? '0' + n : String(n); }

    function stamp(date) {
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
            + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function fileStamp(date) {
        return date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate())
            + '-' + pad(date.getHours()) + pad(date.getMinutes());
    }

    /** 一个分组里的全部记录，按推荐日倒序 */
    function groupEntries(groupId) {
        var db = store.state.db[groupId] || {};
        var dates = Object.keys(db).sort().reverse();
        var entries = [];
        dates.forEach(function (date) {
            (db[date] || []).forEach(function (stock) {
                entries.push({ date: date, stock: stock });
            });
        });
        return entries;
    }

    /** 一只标的的逐日明细：四价是相对它自己前收的涨跌幅，括号里是相对建仓价 */
    function dailyLine(entry) {
        var stock = entry.stock;
        var track = Array.isArray(stock.track) ? stock.track : [];
        var base = quote.entryPrice(track);
        var segments = [];

        for (var i = 0; i < track.length; i++) {
            var record = track[i];
            if (!quote.isValidPrice(record)) continue;
            var prev = util.isNum(record.prevClose) && Number(record.prevClose) > 0
                ? Number(record.prevClose)
                : (i > 0 && quote.isValidPrice(track[i - 1]) ? Number(track[i - 1].price) : null);
            var cells = [record.open, record.high, record.low, record.price].map(function (value) {
                return prev ? pct(quote.pctFrom(value, prev)).replace('%', '') : '—';
            });
            /* D0 只是观察日，还没建仓，累计无意义 —— 不写数，写「—」 */
            var cum = (i === 0 || !base) ? '—' : pct(quote.pctFrom(record.price, base));
            segments.push('D' + i + ' ' + (record.date || '—') + ' ' + cells.join(' ')
                + ' (累计 ' + cum + ')');
        }

        return cell(stock.name || '未命名标的') + '|' + cell(stock.code || '--') + '|'
            + (segments.length ? segments.join(' | ') : '无行情数据');
    }

    function badgeText(stock) {
        var levels = BT.statsCore ? BT.statsCore.levelsOf(stock) : [];
        if (!levels.length) return '—';
        return levels.map(function (level) {
            return level.key + '(' + pct(level.gain) + ')';
        }).join(' ');
    }

    /** 分组级汇总：AI 拿这一行就能横向比指标 */
    function groupSummary(group, entries) {
        var stocks = entries.map(function (entry) { return entry.stock; });
        var summary = BT.statsCore.summaryOf(stocks);
        var hits = BT.statsCore.levelsFor('up').map(function (level) {
            var tally = BT.statsCore.tallyOf(stocks, level);
            return tally.count + '/' + tally.sample;
        });
        return {
            group: group,
            count: stocks.length,
            summary: summary,
            hits: hits
        };
    }

    /* ---------------- 组装 Markdown ---------------- */
    function build() {
        var now = new Date();
        var groups = store.groups().filter(function (group) {
            return !store.isSystemGroup(group.id);
        });
        var favorites = store.isSystemGroup(store.FAVORITES_ID) ? store.favoriteStocks() : [];

        var blocks = [];
        var rows = [];
        var total = 0;
        var payload = groups.map(function (group) {
            var entries = groupEntries(group.id);
            total += entries.length;
            return { group: group, entries: entries };
        });

        blocks.push('# BackTrack 回测数据导出');
        blocks.push('');
        blocks.push('- 导出时间：' + stamp(now));
        blocks.push('- 分组数：' + payload.length + '（收藏组是引用，不重复导出）');
        blocks.push('- 记录数：' + total);
        if (favorites.length) blocks.push('- 收藏引用：' + favorites.length + ' 只（原记录已在各分组内）');
        blocks.push('- 行情：A 股前复权日线，来源东方财富 / 腾讯');
        blocks.push('');
        var ed = quote.entryDayIndex();
        var nextDay = ed + 1;

        blocks.push('## 怎么读这份数据（给分析方）');
        blocks.push('');
        blocks.push('1. **分组名就是选股指标名**。不同分组 = 不同指标打出的推荐池，可以直接横向比较哪个指标更有效。');
        blocks.push('2. **D0 = 加入观察的第一天**；建仓日设为 **D' + ed + '**，按 **D' + ed + ' 的收盘价** 买入；D' + (ed + 1) + '/D' + (ed + 2) + '… 是之后的每个交易日。');
        blocks.push('3. **收盘累计** = 最新收盘价 / 建仓价（D' + ed + ' 收盘价）- 1，代表真实的持有收益。'
            + '还没走到建仓日的天数没有持仓，累计是 `—`。');
        blocks.push('4. **最高累计（逐日相加）** = D' + ed + '…D15 每天 `(当日最高价 / 当日前收 - 1) × 100%`（就是详情页四格里「最高」那个数），'
            + '把这些百分点**直接相加**，不复利、不折算。'
            + '它是「每天冲高那一截叠起来有多厚」的强度指标，不等于到手收益。');
        blocks.push('5. **最大回撤** = 建仓（D' + ed + ' 收盘价）起按时间顺序维护历史最高净值（最高价也参与），逐点算相对峰值的回撤，取最深的那个；没跌破峰值记 0。');
        blocks.push('6. **达标档位**（正向）：D2 收盘 > +2% / D3 > +5% / D5 > +10% / D10 > +15% / D15 > +20%；'
            + '反向为对称的 -2% / -5% / -10% / -15% / -20%。另有建仓次日（D' + nextDay + '）盘中最高涨幅 ≥ +2%…+7% 六档。'
            + '括号里是当天实际涨幅。');
        blocks.push('7. 逐日明细里四个数字是「开、高、低、收」相对**前一交易日收盘**的涨跌幅，'
            + '括号里的「累计」是相对**建仓价（D' + ed + ' 收盘价）**；空白或 `—` 表示当天没有取到行情。');
        blocks.push('');

        blocks.push('## 分组横向对比');
        blocks.push('');
        blocks.push('| 指标（分组） | 只数 | 平均累计 | 胜率 | 平均最高累计 | 平均最大回撤 | D2 达标 | D3 达标 | D5 达标 | D10 达标 | D15 达标 |');
        blocks.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
        payload.forEach(function (item) {
            var info = groupSummary(item.group, item.entries);
            var s = info.summary;
            rows.push('| ' + cell(item.group.name) + ' | ' + info.count
                + ' | ' + pct(s.avgCumulative)
                + ' | ' + (s.winRate === null ? '—' : Math.round(s.winRate) + '%')
                + ' | ' + pct(s.avgHighCum)
                + ' | ' + pct(s.avgDrawdown)
                + ' | ' + info.hits.join(' | ') + ' |');
        });
        if (!rows.length) rows.push('| 暂无分组数据 | — | — | — | — | — | — | — | — | — | — |');
        blocks = blocks.concat(rows);
        blocks.push('');
        blocks.push('> 「D3 达标」等列写作「达标只数 / 有效样本数」：样本只算已经走到该天数且有真实收盘价的标的，'
            + '所以各档分母会不同。');
        blocks.push('');

        /* 每个分组：个股汇总表 + 逐日明细 */
        payload.forEach(function (item) {
            blocks.push('## 指标：' + item.group.name);
            blocks.push('');

            if (!item.entries.length) {
                blocks.push('（该分组暂无记录）');
                blocks.push('');
                return;
            }

            var dates = Object.keys(store.state.db[item.group.id] || {}).sort();
            blocks.push('- 记录数：' + item.entries.length + ' 只');
            blocks.push('- 观察日跨度：' + (dates.length ? dates[0] + ' ~ ' + dates[dates.length - 1] : '—'));
            blocks.push('');
            blocks.push('| # | 名称 | 代码 | 观察日 | 持有天数 | 收盘累计 | 最高累计 | 最大回撤 | 达标档位 |');
            blocks.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');

            item.entries.forEach(function (entry, index) {
                var m = quote.metricsOf(entry.stock);
                blocks.push('| ' + (index + 1)
                    + ' | ' + cell(entry.stock.name || '未命名标的')
                    + ' | ' + cell(entry.stock.code || '--')
                    + ' | ' + cell(entry.date)
                    + ' | ' + (m.validCount ? m.daysTracked : '—')
                    + ' | ' + pct(m.cumulative)
                    + ' | ' + pct(m.highCum)
                    + ' | ' + pct(m.drawdown)
                    + ' | ' + badgeText(entry.stock) + ' |');
            });
            blocks.push('');

            blocks.push('### 逐日明细（开 高 低 收，相对前一交易日收盘）');
            blocks.push('');
            blocks.push('```');
            item.entries.forEach(function (entry) {
                blocks.push(dailyLine(entry));
            });
            blocks.push('```');
            blocks.push('');
        });

        blocks.push('---');
        blocks.push('生成自 BackTrack · 仅供复盘，不构成投资建议。');

        return {
            text: blocks.join('\n'),
            name: 'backtrack-' + fileStamp(now) + '.md',
            count: total
        };
    }

    /* ---------------- 交付 ---------------- */
    function download(text, filename, mime) {
        var blob = new Blob([text], { type: mime + ';charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var link = document.createElement('a');
        link.href = url;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    }

    /**
     * 有系统分享面板就走分享：「微信」直接出现在第一屏，关掉面板就等于取消，
     * 不会再偷偷存一份到本地。不支持时才退回下载。
     */
    function deliver(text, filename, mime, message) {
        var file = null;
        try {
            file = new File([text], filename, { type: mime });
        } catch (error) { file = null; }

        if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
            navigator.share({ files: [file], title: filename }).then(function () {
                util.showToast(message);
            }, function (error) {
                if (error && error.name === 'AbortError') return;
                download(text, filename, mime);
                util.showToast(message + '，已存到本地');
            });
            return;
        }

        download(text, filename, mime);
        util.showToast(message + '，已存到本地');
    }

    /* ---------------- 出口 ---------------- */
    function runMarkdown() {
        var pack;
        try {
            pack = build();
        } catch (error) {
            console.error('[BackTrack] 导出失败', error);
            util.showToast('导出失败，请重试');
            return;
        }

        if (!pack.count) { util.showToast('还没有可以导出的记录'); return; }
        deliver(pack.text, pack.name, 'text/markdown', '已导出 ' + pack.count + ' 条记录');
    }

    /** 整份备份：分组、记录、行情、收藏、当前分组，全在里头 */
    function backupBuild() {
        return {
            text: JSON.stringify(store.backupOf()),
            name: 'backtrack-backup-' + fileStamp(new Date()) + '.json',
            count: store.totalRecords()
        };
    }

    function runBackup() {
        var pack;
        try {
            pack = backupBuild();
        } catch (error) {
            console.error('[BackTrack] 备份失败', error);
            util.showToast('备份失败，请重试');
            return;
        }

        if (!pack.count) { util.showToast('还没有可以备份的记录'); return; }
        deliver(pack.text, pack.name, 'application/json', '已备份 ' + pack.count + ' 条记录');
    }

    /** 「导出」先问一句：给 AI 看的报告，还是换设备用的备份 */
    function runMenu() {
        if (!BT.actionSheet) { runMarkdown(); return; }

        BT.actionSheet.open({
            title: '导出',
            options: [
                { value: 'backup', label: '数据备份（.json）', desc: '换手机 / 换浏览器时导入它，整份恢复' },
                { value: 'report', label: '分析报告（.md）', desc: '分组对比表 + 逐日行情，丢给 AI 做分析' }
            ],
            onPick: function (value) {
                if (value === 'backup') runBackup();
                else runMarkdown();
            }
        });
    }

    BT.exporter = {
        run: runMenu,
        runMarkdown: runMarkdown,
        runBackup: runBackup,
        build: build,
        backupBuild: backupBuild
    };
})(window.BT);
