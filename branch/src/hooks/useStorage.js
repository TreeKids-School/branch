import { firestore, auth } from '../firebase';
import { 
    doc, getDoc, setDoc, updateDoc, collection, getDocs, deleteDoc, 
    addDoc, serverTimestamp, query, where, orderBy, Timestamp, arrayUnion, runTransaction
} from 'firebase/firestore';
import { createCommunicationWriter, changedResultFields, metadataOnlyReport, keepConflictAlternatives } from '../utils/communicationSafety';
import { draftScopeKey } from '../utils/reportScope';
import { createAuditCorrectionWriter } from '../utils/auditCorrection';

const correctAuditCommunication = createAuditCorrectionWriter({
    transact: callback => runTransaction(firestore, callback),
    reportRef: reportId => doc(firestore, 'reports', reportId),
    sharedRef: (childId, date) => doc(firestore, 'children', childId, 'app_categories', '書類管理', 'tree_communications', date),
    historyRef: (reportId, eventId) => doc(firestore, 'reports', reportId, 'communicationVersions', eventId),
    id: () => crypto.randomUUID(), now: () => new Date().toISOString()
});

const writeResultPatch = createCommunicationWriter({
    transact: callback => runTransaction(firestore, callback),
    reportRef: reportId => doc(firestore, 'reports', reportId),
    sharedRef: (childId, date) => doc(firestore, 'children', childId, 'app_categories', '書類管理', 'tree_communications', date),
    historyRef: (reportId, eventId) => doc(firestore, 'reports', reportId, 'communicationVersions', eventId),
    id: () => crypto.randomUUID(), now: () => new Date().toISOString()
});

const isLocal = () => false; // Force Firestore for testing/deployment

const localGet = (k) => {
    try { return JSON.parse(localStorage.getItem('care_pro_local_' + k) || 'null'); }
    catch { return null; }
};
const localSet = (k, v) => localStorage.setItem('care_pro_local_' + k, JSON.stringify(v));

const performLocalAction = (payload) => {
    const { action, data, childId, date, officeId } = payload;
    switch (action) {
        case 'getMasterChildren': return localGet('master_children') || [];
        case 'saveMasterChildren': localSet('master_children', data); return { status: 'OK' };
        case 'getChildren': return localGet('children') || [];
        case 'setChildren': localSet('children', data); return { status: 'OK' };
        case 'getReport': {
            const reportKey = officeId ? `report_${officeId}_${date}` : `report_${date}`;
            return localGet(reportKey) || null;
        }
        case 'saveReport': {
            const reportKey = officeId ? `report_${officeId}_${date}` : `report_${date}`;
            localSet(reportKey, data);
            const indexKey = officeId ? `reports_index_${officeId}` : 'reports_index';
            let index = localGet(indexKey) || [];
            if (!Array.isArray(index)) index = [];
            if (!index.includes(date)) { index.push(date); localSet(indexKey, index); }
            return { status: 'OK' };
        }
        case 'getReportIndex': {
            const indexKey = officeId ? `reports_index_${officeId}` : 'reports_index';
            return localGet(indexKey) || [];
        }
        case 'rebuildIndex': {
            const indexKey = officeId ? `reports_index_${officeId}` : 'reports_index';
            const prefix = officeId ? `report_${officeId}_` : 'report_';
            const fullPrefix = 'care_pro_local_' + prefix;
            const keys = Object.keys(localStorage).filter(k => k.startsWith(fullPrefix));
            const dates = keys.map(k => k.replace(fullPrefix, '')).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
            localSet(indexKey, dates);
            return dates;
        }
        case 'getAttendance': {
            const attendanceKey = officeId ? `attendance_${officeId}_${date}` : `attendance_${date}`;
            return localGet(attendanceKey) || {};
        }
        case 'saveAttendance': {
            const attendanceKey = officeId ? `attendance_${officeId}_${date}` : `attendance_${date}`;
            localSet(attendanceKey, data);
            return { status: 'OK' };
        }
        case 'updateDailyReportChildData': {
            const reportKey = officeId ? `report_${officeId}_${date}` : `report_${date}`;
            const report = localGet(reportKey) || {
                children: payload.childrenList || [],
                messages: {},
                results: {},
                summaryC: '',
                dailyTable: {},
                globalLog: { admin: '', supervisor: '', notice: '', activities: '', programTitle: '', programSummary: '' },
                changeLogs: [],
                updatedAt: new Date().toISOString()
            };
            
            const { childId, result, tableRow, messagesList, changeLogs } = payload;
            if (result !== undefined) {
                if (!report.results) report.results = {};
                report.results[childId] = result;
            }
            if (tableRow !== undefined) {
                if (!report.dailyTable) report.dailyTable = {};
                report.dailyTable[childId] = tableRow;
            }
            if (messagesList !== undefined) {
                if (!report.messages) report.messages = {};
                report.messages[childId] = messagesList;
            }
            if (changeLogs !== undefined) {
                report.changeLogs = changeLogs;
            }
            report.updatedAt = new Date().toISOString();
            localSet(reportKey, report);
            return { status: 'OK' };
        }
        default: return null;
    }
};

export const callStorage = async (payload, setConnectionStatus, setLastError) => {
    const { action, data, childId, date } = payload;

    if (isLocal()) {
        setConnectionStatus?.('local');
        return performLocalAction(payload);
    }

    try {
        switch (action) {
            case 'getMasterChildren': {
                const projectId = firestore.app.options.projectId;
                console.log(`[Firestore Debug] Fetching children from project: ${projectId}`);
                const colRef = collection(firestore, 'children');
                const snap = await getDocs(colRef);
                console.log(`[Firestore Debug] Successfully fetched ${snap.docs.length} children.`);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.docs
                    .map(doc => ({ id: doc.id, ...doc.data() }))
                    .filter(child => child.name || child.lastName); // name または lastName があるドキュメントを表示
            }
            case 'saveMasterChildren': {
                const child = Array.isArray(data) ? null : data;
                const { userId } = payload;
                if (child && child.id) {
                    const docRef = doc(firestore, 'children', child.id);
                    await setDoc(docRef, { 
                        ...child, 
                        createdBy: userId || null,
                        updatedAt: new Date().toISOString() 
                    }, { merge: true });
                }
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'deleteMasterChild': {
                const { id } = payload;
                if (!id) throw new Error('id is required for deletion');
                const docRef = doc(firestore, 'children', id);
                await deleteDoc(docRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'getChildren': {
                // In the new project, we might still want a per-day children list 
                // but the master list is now in artifacts/.../children.
                // For now, let's keep reports and daily children list in their old paths 
                // (reports/{date}) but they will be on the new project.
                const docRef = doc(firestore, 'reports', date);
                const snap = await getDoc(docRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.exists() ? (snap.data().children || []) : [];
            }
            case 'setChildren': {
                // This is typically called when saving the daily report.
                // Handled in saveReport.
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'getOffices': {
                const colRef = collection(firestore, 'offices');
                const snap = await getDocs(colRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            }
            case 'getReport': {
                const reportId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'reports', reportId);
                const snap = await getDoc(docRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.exists() ? snap.data() : null;
            }
            case 'saveReport': {
                const reportId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'reports', reportId);
                // Bulk metadata saves never carry communication bodies. Imports
                // must supply the state they actually read and use guarded writes.
                if ((data.results || data.messages) && !Object.prototype.hasOwnProperty.call(payload, 'baseReport')) {
                    throw Object.assign(new Error('通信を含む一括保存には保存元の確認が必要です。'), { code: 'communication-base-required' });
                }
                if (data.results) {
                    for (const [cid, next] of Object.entries(data.results)) {
                        const previous = payload.baseReport?.results?.[cid] || {};
                        const patch = changedResultFields(previous, next);
                        if (Object.keys(patch).length) await writeResultPatch({ reportId, childId: cid, date,
                            officeId: payload.officeId, patch, baseD: previous.D || '', authorId: auth.currentUser?.uid });
                    }
                }
                if (data.messages) {
                    // Intentional imports only. Normal saves omit this entire map.
                    await runTransaction(firestore, async transaction => {
                        const snapshot = await transaction.get(docRef);
                        const current = snapshot.exists() ? snapshot.data().messages || {} : {};
                        for (const [cid, next] of Object.entries(data.messages)) {
                            const base = payload.baseReport?.messages?.[cid] || [];
                            if (JSON.stringify(next) === JSON.stringify(base)) continue;
                            if (JSON.stringify(current[cid] || []) !== JSON.stringify(base)) {
                                throw Object.assign(new Error('チャットメモが更新されています。取り込みを中止しました。元ファイルと保存済みメモを確認してください。'), { code: 'chat-conflict' });
                            }
                            transaction.set(docRef, { messages: { [cid]: next } }, { merge: true });
                        }
                    });
                }
                const finalData = metadataOnlyReport(data);
                if (Object.keys(finalData).length) await setDoc(docRef, finalData, { mergeFields: Object.keys(finalData) });
                
                // Update index
                const indexDocId = payload.officeId ? `reports_index_${payload.officeId}` : 'reports_index';
                const idxRef = doc(firestore, 'meta', indexDocId);
                const idxSnap = await getDoc(idxRef);
                let index = idxSnap.exists() ? (idxSnap.data().dates || []) : [];
                if (!index.includes(date)) { 
                    index.push(date); 
                    await setDoc(idxRef, { dates: index }); 
                }
                
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'getReportIndex': {
                const indexDocId = payload.officeId ? `reports_index_${payload.officeId}` : 'reports_index';
                const idxRef = doc(firestore, 'meta', indexDocId);
                const snap = await getDoc(idxRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.exists() ? (snap.data().dates || []) : [];
            }
            case 'rebuildIndex': {
                const querySnap = await getDocs(collection(firestore, 'reports'));
                const newIndex = querySnap.docs.map(d => d.id).sort();
                const idxRef = doc(firestore, 'meta', 'reports_index');
                await setDoc(idxRef, { dates: newIndex });
                setConnectionStatus?.('online'); setLastError?.(null);
                return newIndex;
            }
            case 'saveIndividualTreeComm': {
                const { childId, date, data } = payload;
                if (!childId || !date) throw new Error('childId and date are required for individual save');
                if ('tree_comm_text' in data || 'future_plan' in data) throw Object.assign(
                    new Error('通信本文と今後の予定は、確認付きの専用保存から更新してください。'), { code: 'communication-base-required' });
                // Path: children/{childId}/app_categories/書類管理/tree_communications/{date}
                const docRef = doc(firestore, 'children', childId, 'app_categories', '書類管理', 'tree_communications', date);
                await setDoc(docRef, {
                    ...data,
                    updatedAt: new Date().toISOString()
                }, { merge: true });
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'saveChildResultPatch': {
                const reportId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const outcome = await writeResultPatch({ ...payload, reportId, authorId: auth.currentUser?.uid });
                setConnectionStatus?.('online'); setLastError?.(null);
                return outcome;
            }
            case 'correctAuditCommunication': {
                if (payload.projectId !== firestore.app.options.projectId) throw new Error('保存先プロジェクトが一致しません。');
                return correctAuditCommunication({ ...payload, authorId: auth.currentUser?.uid });
            }
            case 'updateDailyReportChildData': {
                const reportId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'reports', reportId);
                const { childId, result, tableRow, messagesList, childrenList, changeLogs } = payload;
                
                const updateData = {
                    updatedAt: new Date().toISOString()
                };
                if (result !== undefined) throw Object.assign(new Error('通信の編集は専用の保存処理を使用してください。'), { code: 'communication-base-required' });
                if (tableRow !== undefined) {
                    updateData[`dailyTable.${childId}`] = tableRow;
                }
                if (messagesList !== undefined) {
                    updateData[`messages.${childId}`] = messagesList;
                }
                if (changeLogs !== undefined) {
                    updateData.changeLogs = changeLogs;
                }
                
                const snap = await getDoc(docRef);
                if (snap.exists()) {
                    await updateDoc(docRef, updateData);
                } else {
                    const initialData = {
                        children: childrenList || [],
                        messages: messagesList ? { [childId]: messagesList } : {},
                        results: result ? { [childId]: result } : {},
                        summaryC: '',
                        dailyTable: tableRow ? { [childId]: tableRow } : {},
                        globalLog: { admin: '', supervisor: '', notice: '', activities: '', programTitle: '', programSummary: '' },
                        changeLogs: changeLogs || [],
                        updatedAt: new Date().toISOString()
                    };
                    await setDoc(docRef, initialData);
                }
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'getDailyReports': {
                const { childId } = payload;
                if (!childId) throw new Error('childId is required');
                const colRef = collection(firestore, 'daily_reports');
                const q = query(colRef, where('childId', '==', childId), orderBy('date', 'desc'));
                const snap = await getDocs(q);
                return snap.docs.map(d => {
                    const data = d.data();
                    return {
                        id: d.id,
                        ...data,
                        date: data.date?.toDate?.() ? data.date.toDate().toISOString().split('T')[0] : data.date // Convert to YYYY-MM-DD
                    };
                });
            }
            case 'saveDailyReport': {
                const { childId, date, externalInfo, staffName, id } = payload.data;
                const dailyRef = collection(firestore, 'daily_reports');
                
                const dateObj = new Date(date);
                const timestamp = Timestamp.fromDate(dateObj);
                
                const docData = {
                    childId,
                    date: timestamp,
                    externalInfo,
                    staffName,
                    updatedAt: serverTimestamp()
                };

                if (id) {
                    await setDoc(doc(firestore, 'daily_reports', id), docData, { merge: true });
                } else {
                    await addDoc(dailyRef, docData);
                }
                return { status: 'OK' };
            }
            case 'deleteDailyReport': {
                const { id } = payload;
                if (!id) throw new Error('id is required');
                await deleteDoc(doc(firestore, 'daily_reports', id));
                return { status: 'OK' };
            }
            case 'getStaffNames': {
                const projectId = firestore.app.options.projectId;
                const currentUser = auth.currentUser;
                console.log(`[Firestore Debug] User: ${currentUser ? currentUser.email : 'NOT LOGGED IN'} (${currentUser ? currentUser.uid : 'N/A'})`);
                console.log(`[Firestore Debug] Fetching staff from project: ${projectId}`);
                
                let snap;
                try {
                    const colRef = collection(firestore, 'staff');
                    snap = await getDocs(colRef);
                } catch (e) {
                    console.warn('[Firestore Debug] Failed to fetch from "staff" collection, trying "staffs"...', e.message);
                    const colRef = collection(firestore, 'staffs');
                    snap = await getDocs(colRef);
                }

                console.log(`[Firestore Debug] Successfully fetched ${snap.docs.length} staff members.`);
                const results = snap.docs.map(doc => {
                    const data = doc.data();
                    console.log(`[Firestore Debug] Staff Doc ID: ${doc.id}, Data:`, data);
                    const name = data.name || (data.lastName && data.firstName ? `${data.lastName} ${data.firstName}` : doc.id);
                    return { id: doc.id, ...data, name };
                });
                setConnectionStatus?.('online'); setLastError?.(null);
                return results;
            }
            case 'getStaffList': {
                let snap;
                try {
                    const colRef = collection(firestore, 'staff');
                    snap = await getDocs(colRef);
                } catch (e) {
                    console.warn('[Firestore Debug] getStaffList failed on "staff", trying "staffs"...', e.message);
                    const colRef = collection(firestore, 'staffs');
                    snap = await getDocs(colRef);
                }
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.docs.map(doc => {
                    const data = doc.data();
                    const name = data.name || (data.lastName && data.firstName ? `${data.lastName} ${data.firstName}` : doc.id);
                    return { id: doc.id, ...data, name };
                });
            }
            case 'getAttendance': {
                if (!date) throw new Error('date is required for getAttendance');
                const attendanceId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'attendance', attendanceId);
                const snap = await getDoc(docRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.exists() ? snap.data() : {};
            }
            case 'saveAttendance': {
                if (!date) throw new Error('date is required for saveAttendance');
                const attendanceId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'attendance', attendanceId);
                await setDoc(docRef, data, { merge: true });
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            // ===== 変更履歴（専用コレクション） =====
            case 'getChangeLogs': {
                if (!date) throw new Error('date is required for getChangeLogs');
                const logDocId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'changeLogs', logDocId);
                const snap = await getDoc(docRef);
                setConnectionStatus?.('online'); setLastError?.(null);
                return snap.exists() ? (snap.data().logs || []) : [];
            }
            case 'saveChangeLogs': {
                // payload.logs = array of new log entries to append
                if (!date) throw new Error('date is required for saveChangeLogs');
                const logDocId = payload.officeId ? `${payload.officeId}_${date}` : date;
                const docRef = doc(firestore, 'changeLogs', logDocId);
                const { logs: newEntries } = payload;
                if (!newEntries || newEntries.length === 0) return { status: 'OK' };
                await setDoc(docRef, {
                    logs: arrayUnion(...newEntries),
                    date,
                    officeId: payload.officeId || null,
                    updatedAt: new Date().toISOString()
                }, { merge: true });
                setConnectionStatus?.('online'); setLastError?.(null);
                return { status: 'OK' };
            }
            case 'cleanupOldChangeLogs': {
                // 今日より前の changeLogs ドキュメントを削除する
                const today = new Date().toISOString().slice(0, 10); // 'YYYY-MM-DD'
                const colRef = collection(firestore, 'changeLogs');
                const q = query(colRef, where('date', '<', today));
                const snap = await getDocs(q);
                const deletePromises = snap.docs.map(d => deleteDoc(d.ref));
                await Promise.all(deletePromises);
                setConnectionStatus?.('online'); setLastError?.(null);
                console.log(`[ChangeLog Cleanup] Deleted ${snap.docs.length} old changeLogs documents.`);
                return { deleted: snap.docs.length };
            }
            default: return null;

        }
    } catch (e) {
        if (e.code === 'communication-conflict') {
            try {
                keepConflictAlternatives(localStorage, draftScopeKey(date, payload.officeId, e.details.childId),
                    [e.details.localD, e.details.reportD, e.details.sharedD]);
            } catch (backupError) { console.warn('Failed to retain communication alternatives locally:', backupError); }
        }
        const projectId = firestore.app.options.projectId;
        console.error(`[Firestore Error] Failed during action: ${action} on project: ${projectId}`, e);
        setConnectionStatus?.('offline');
        setLastError?.(e.message || 'Network Error');
        // Confirmed chat sends must not masquerade as success via a local fallback.
        if (payload.requireCloud || String(e.code || '').startsWith('communication-') || e.code === 'chat-conflict' || action === 'saveChildResultPatch' || action === 'correctAuditCommunication' || action === 'saveReport') throw e;
        return performLocalAction(payload);
    }
};
