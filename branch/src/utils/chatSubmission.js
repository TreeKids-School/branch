export function isChatSendShortcut(event) {
    return event.key === 'Enter' && !!(event.ctrlKey || event.metaKey) &&
        !event.isComposing && !event.nativeEvent?.isComposing &&
        event.keyCode !== 229 && event.nativeEvent?.keyCode !== 229 && !event.repeat;
}

// Keep the draft intact until the caller has confirmed persistent storage.
export function createChatSubmission({ getDraft, save, onSuccess, onError, onPending }) {
    let pending = false;
    return async () => {
        const draft = getDraft();
        if (pending || draft.composing || !draft.childId || !draft.text.trim()) return false;
        pending = true;
        onPending(true);
        try {
            await save(draft);
            onSuccess(draft);
            return true;
        } catch (error) {
            onError(error);
            return false;
        } finally {
            pending = false;
            onPending(false);
        }
    };
}

export function sameChatDraft(a, b) {
    return a.childId === b.childId && a.date === b.date && a.officeId === b.officeId && a.text === b.text &&
        a.tags.length === b.tags.length && a.tags.every((tag, index) => tag === b.tags[index]);
}
