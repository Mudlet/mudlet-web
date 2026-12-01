import { describe, expect, it } from 'vitest';
import { cascadedValues, parseQss, type QssNode } from '../../src/ui/qss/qssCascade';

const W = ['QWidget'];
const root: QssNode = { classes: ['QMainWindow', ...W], objectName: 'mudlet', parent: null };
const frame: QssNode = { classes: W, objectName: 'MainFrame', parent: { classes: W, objectName: '', parent: root } };
const label: QssNode = {
    classes: ['TLabel', 'QLabel', 'QFrame', ...W], objectName: 'label_p_x', parent: frame,
    props: { text: 'hi' },
};

const size = (sheet: string, node: QssNode = label) =>
    cascadedValues({ ...node, parent: node.parent }, [sheet]).get('font-size');

describe('qssCascade', () => {
    it('matches from the widget out, taking the nearest ancestor that fits', () => {
        expect(size('#MainFrame > QLabel { font-size: 9pt; }')).toBe('9pt');
        expect(size('QMainWindow > QWidget QLabel { font-size: 9pt; }')).toBeUndefined();
        expect(size('QMainWindow QLabel { font-size: 9pt; }')).toBe('9pt');
    });

    it('looks only at the subject\'s states and lets the more specific rule win', () => {
        expect(size('QMainWindow:hover QLabel { font-size: 9pt; }')).toBe('9pt');
        expect(size('QLabel:hover { font-size: 9pt; }')).toBeUndefined();
        expect(size('QWidget QLabel { font-size: 9pt; } QLabel { font-size: 7pt; }')).toBe('9pt');
        expect(size('QLabel[text="hi"] { font-size: 9pt; }')).toBe('9pt');
        expect(size('QLabel[objectName^="label_"] { font-size: 9pt; }')).toBe('9pt');
    });

    it('stops reading at a selector it cannot parse, and reads a bare sheet as * { }', () => {
        expect(parseQss('QLabel { color: red; } QLabel:nth-child(1) { } QWidget { }')).toHaveLength(1);
        expect(parseQss('QLabel { color: red; } QLabel:nth-child(odd) { } QWidget { }')).toHaveLength(3);
        expect(size('font-size: 17pt;')).toBe('17pt');
    });

    it('lets a sheet nearer the widget win whatever its selectors', () => {
        const own = { ...label, sheet: 'QLabel { font-size: 7pt; }' };
        expect(cascadedValues(own, ['#MainFrame > QLabel { font-size: 9pt; }']).get('font-size')).toBe('7pt');
    });
});
