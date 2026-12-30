import { createContext, useContext, useSyncExternalStore } from 'react';
import type { PackageUi } from './PackageUi';

/** The session's PackageUi, for what the phone layout draws. None outside a session's layout: everything is drawn. */
export const PackageUiContext = createContext<PackageUi | null>(null);

const noSubscription = () => () => {};
const noVersion = () => 0;

/** The PackageUi in context, re-rendering the caller when what it leaves out may have changed. */
export function usePackageUi(): PackageUi | null {
    const ui = useContext(PackageUiContext);
    useSyncExternalStore(ui?.subscribe ?? noSubscription, ui?.drawnVersion ?? noVersion, noVersion);
    return ui;
}
