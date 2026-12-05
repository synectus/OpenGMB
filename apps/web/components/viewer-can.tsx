"use client";
import { createContext, useContext, type ReactNode } from "react";

/** The fix-button permissions (lib/failure-labels.ts FIX_PERMISSIONS) the signed-in person holds. Outside the app shell nobody holds any. */
const Granted = createContext<readonly string[]>([]);
export const ViewerCan = ({ granted, children }: { granted: readonly string[]; children: ReactNode }) => (
  <Granted.Provider value={granted}>{children}</Granted.Provider>
);
export const useGranted = () => useContext(Granted);
