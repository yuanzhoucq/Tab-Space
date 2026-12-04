// Pinned sessions. "@Pinned" is a reserved tag and part of the sync contract,
// like "@Favorite" and "@Trash": the iOS app and the Safari menu read it too.
// A pinned session stays above every unpinned one in each list but Trash.
// Matched case-insensitively, as the native apps do.

export const PINNED_TAG = "@Pinned"

export function isPinnedTagName(name) {
    return typeof name === "string" && name.toLowerCase() === PINNED_TAG.toLowerCase()
}

export function isPinnedSession(session) {
    return Boolean(session && Array.isArray(session.tags)
        && session.tags.some(tag => tag && isPinnedTagName(tag.name)))
}

function isTrashed(session) {
    return Boolean(session && Array.isArray(session.tags)
        && session.tags.some(tag => tag && tag.name === "@Trash"))
}

// Pinned, untrashed sessions first; both parts keep the native order. Trash
// ignores pins, so a trashed pinned session stays where the app listed it.
export function pinnedFirst(sessions) {
    if (!Array.isArray(sessions)) return sessions
    const pinned = []
    const rest = []
    for (const session of sessions) {
        if (isPinnedSession(session) && !isTrashed(session)) pinned.push(session)
        else rest.push(session)
    }
    return pinned.length === 0 ? sessions : pinned.concat(rest)
}

export function withPin(tags, pinned) {
    const others = (tags || []).filter(tag => !(tag && isPinnedTagName(tag.name)))
    return pinned ? others.concat([{ name: PINNED_TAG }]) : others
}
