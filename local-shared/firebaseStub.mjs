// Every Firebase import in the isolated build resolves here. No SDK, endpoint,
// config, credential or fallback connection is bundled.
export const firestore = { app: { options: { projectId: 'local-fictional-only' } } };
export const auth = { currentUser: { uid: 'local-diary-staff', email: 'local@example.invalid' } };
const blocked = () => { throw new Error('旧Firestoreの読書きはローカル検証では無効です。'); };
export const doc = (db, ...parts) => ({ parts });
export const collection = doc;
export class FieldPath { constructor(...parts) { this.parts = parts; } }
export const deleteField = () => null;
export const onSnapshot = blocked, setDoc = blocked, updateDoc = blocked, runTransaction = blocked;
export const getDocFromServer = blocked, getDocs = blocked, getDocsFromServer = blocked;
export const query = blocked, where = blocked, orderBy = blocked, limit = blocked, startAfter = blocked, documentId = blocked;
export const onAuthStateChanged = (value, callback) => { let alive = true; queueMicrotask(() => { if (alive) callback(auth.currentUser); }); return () => { alive = false; }; };
export const signOut = blocked, signInWithEmailAndPassword = blocked, createUserWithEmailAndPassword = blocked;
