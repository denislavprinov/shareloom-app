// Stands in for `firebase/auth`: the harness signs nobody in, and a click on a sign-in button changes nothing.
const done = async () => {}

export const browserSessionPersistence = {}
export const indexedDBLocalPersistence = {}
export const GoogleAuthProvider = { credential: () => ({}) }
export const onAuthStateChanged = () => () => {}
export const setPersistence = done
export const signInWithCredential = done
export const signInWithEmailAndPassword = done
export const createUserWithEmailAndPassword = done
export const sendEmailVerification = done
export const sendPasswordResetEmail = done
export const signOut = done
