import { initializeApp, getApps, getApp } from 'firebase/app';
import { getFirestore } from 'firebase/firestore';
import { getAnalytics, isSupported } from 'firebase/analytics';

const env = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};

export const isFirebaseConfigured = Boolean(
	env.VITE_FIREBASE_API_KEY && env.VITE_FIREBASE_PROJECT_ID
);

const firebaseConfig = {
	apiKey: env.VITE_FIREBASE_API_KEY || undefined,
	authDomain: env.VITE_FIREBASE_AUTH_DOMAIN || undefined,
	projectId: env.VITE_FIREBASE_PROJECT_ID || undefined,
	storageBucket: env.VITE_FIREBASE_STORAGE_BUCKET || undefined,
	messagingSenderId: env.VITE_FIREBASE_MESSAGING_SENDER_ID || undefined,
	appId: env.VITE_FIREBASE_APP_ID || undefined,
	measurementId: env.VITE_FIREBASE_MEASUREMENT_ID || undefined
};

if (env.VITE_FIREBASE_MEASUREMENT_ID) {
	firebaseConfig.measurementId = env.VITE_FIREBASE_MEASUREMENT_ID;
}

export const app = isFirebaseConfigured
	? getApps().length
		? getApp()
		: initializeApp(firebaseConfig)
	: null;

export const db = getFirestore(app);

/**
 * Inicializa o Firebase Analytics apenas em ambiente de navegador compatível.
 */
export async function initAnalytics() {
	if (isFirebaseConfigured && typeof window !== 'undefined' && (await isSupported())) {
		return getAnalytics(app);
	}
	return null;
}

