import { doc, getDocFromServer } from 'firebase/firestore';
import { firestore } from '../firebase';
import { auditCache } from './auditCache';
import { createMonthlyAuditStore } from './monthlyAudit';

function assertProject(scope) {
    if (scope.projectId !== firestore.app.options.projectId) throw new Error('取得先のプロジェクトが一致しません。');
}
export const monthlyAuditStore = createMonthlyAuditStore({
    cache: auditCache,
    readReport: async (scope, date) => {
        assertProject(scope);
        const snapshot = await getDocFromServer(doc(firestore, 'reports', `${scope.officeId}_${date}`));
        return snapshot.exists() ? snapshot.data() : null;
    },
    readShared: async (scope, childId, date, variant) => {
        assertProject(scope);
        const id = variant === 'office' ? `${scope.officeId}_${date}` : date;
        const snapshot = await getDocFromServer(doc(firestore, 'children', childId, 'app_categories', '書類管理', 'tree_communications', id));
        return snapshot.exists() ? { text: snapshot.data().tree_comm_text } : null;
    }
});
