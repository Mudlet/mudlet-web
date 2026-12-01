import { useMemo, useSyncExternalStore } from 'react';
import { useAppStore } from '../../../storage';
import { selectProfileField } from '../../../storage/schema';
import type { PackageUi } from '../../PackageUi';

const NONE: string[] = [];

/**
 * Under a package not made for a phone whose interface the phone layout leaves out,
 * or that the player shows anyway: the line saying so, and the switch to show it.
 */
export function PackageInterfaceSwitch({ connectionId, packageUi, pkg }: {
    connectionId: string;
    packageUi: PackageUi;
    pkg: string;
}) {
    const version = useSyncExternalStore(packageUi.subscribe, packageUi.anyVersion);
    const largerScreens = useMemo(() => packageUi.madeForLargerScreens(), [packageUi, version]);
    const shown = useAppStore(s => selectProfileField(s, connectionId, 'packageUiShown')) ?? NONE;
    const patchConnectionProfile = useAppStore(s => s.patchConnectionProfile);
    const shownAnyway = shown.includes(pkg);
    if (!largerScreens.has(pkg) || !(packageUi.mobileLayout || shownAnyway)) return null;

    return (
        <div className="script-editor__pkg-interface">
            <span>
                {shownAnyway ? 'Made for larger screens' : 'Made for larger screens: its interface is hidden here'}
            </span>
            <label>
                <input
                    type="checkbox"
                    checked={shownAnyway}
                    onChange={e => patchConnectionProfile(connectionId, {
                        packageUiShown: e.target.checked ? [...shown, pkg] : shown.filter(p => p !== pkg),
                    })}
                />
                Show its interface anyway
            </label>
        </div>
    );
}
