import { collection, getDocs, query, where } from '../lib/clinicalFirestore';
import { firestore } from '../firebase';
import { createStaffTaskStore } from './staffTasks';

export const staffTaskStore = createStaffTaskStore({
    readStaffTasks: async (staffId, month) => {
        // A normal subcollection single-field query uses the existing indexes.
        // No collection-group index or Firestore configuration change required.
        const snapshot = await getDocs(query(collection(firestore, 'staff', staffId, 'tasks'), where('planMonth', '==', month)));
        return snapshot.docs.map(document => ({ id: document.id, data: document.data() }));
    }
});
