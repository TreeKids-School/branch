const STUDY_TAG = /【(?:ツリープリント|ツリー式学習|学習|宿題|プリント)】/;
const STUDY_TAG_NAMES = new Set(['ツリープリント', 'ツリー式学習', '学習', '宿題', 'プリント']);

export function normalizeStudyText(text) {
    return String(text || '').normalize('NFKC')
        .replace(/【(?:ツリープリント|ツリー式学習|学習|宿題|プリント|プログラム|共有|備考|おやつ|自由時間|今後の予定)】/g, '')
        .replace(/[\s\p{P}\p{Z}]/gu, '');
}

export function learningMessages(messages) {
    if (!Array.isArray(messages)) return [];
    return messages.filter(message => {
        if (!message || typeof message.text !== 'string') return false;
        const tags = (Array.isArray(message.tag) ? message.tag.join(' ') : String(message.tag || '')).normalize('NFKC');
        return STUDY_TAG.test(tags) || tags.split(/\s+/).some(tag => STUDY_TAG_NAMES.has(tag)) || STUDY_TAG.test(message.text);
    });
}

export function compareStudyMessage(text, treeText) {
    const source = normalizeStudyText(text);
    const target = normalizeStudyText(treeText);
    // Very short routine phrases provide too little evidence of a specific day.
    if (source.length < 8) return 'short';
    if (target.includes(source)) return 'matched';
    const sentences = String(text).split(/[。！？!?\n\r]+/)
        .map(normalizeStudyText).filter(sentence => sentence.length >= 12);
    return sentences.some(sentence => target.includes(sentence)) ? 'partial' : 'unmatched';
}

// Additional candidates contain only this child's communications, never other reports.
export function compareStudyHistory(records, evidence, candidates = records) {
    const allRecords = [...new Map([...candidates, ...records].map(record => [record.date, record])).values()];
    const results = {};
    for (const record of records) {
        const source = evidence[record.date];
        const messages = source?.status === 'ready' ? learningMessages(source.messages) : [];
        const items = messages.map(message => {
            const normalized = normalizeStudyText(message.text);
            return {
                ...message,
                match: compareStudyMessage(message.text, record.text),
                otherDates: normalized.length < 20 ? [] : allRecords
                    .filter(other => other.date !== record.date &&
                        normalizeStudyText(other.text).includes(normalized))
                    .map(other => other.date)
            };
        });
        const comparable = items.filter(item => item.match !== 'short');
        const status = source?.status !== 'ready' ? 'unchecked' : !items.length ? 'no-memos' : !comparable.length ? 'short' :
            comparable.every(item => item.match === 'matched') ? 'matched' :
                comparable.some(item => item.match === 'matched' || item.match === 'partial') ? 'partial' : 'unmatched';
        const normalizedTree = normalizeStudyText(record.text);
        results[record.date] = { status, items, incomingDates: [], duplicateDates: normalizedTree.length < 20 ? [] : allRecords
            .filter(other => other.date !== record.date && normalizeStudyText(other.text) === normalizedTree)
            .map(other => other.date).sort() };
    }
    for (const [date, result] of Object.entries(results)) {
        for (const item of result.items) {
            for (const otherDate of item.otherDates) {
                const target = results[otherDate];
                if (target && !target.incomingDates.includes(date)) target.incomingDates.push(date);
            }
        }
    }
    return results;
}
