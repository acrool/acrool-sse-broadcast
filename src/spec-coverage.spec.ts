import * as fs from 'node:fs';
import * as path from 'node:path';

import {describe, expect, it} from 'vitest';

/*
 * 規格與測試的對應：SPEC.md 的每個規則編號至少有一個測試，測試也不指向不存在的規則。
 * 這支測試檢查的是「對應」本身，不屬於任何一條規則。
 */

const ROOT = path.resolve(__dirname, '..');
const SELF = path.basename(__filename);

/** 規格裡定義規則的那一列：`| PAR-001 | 規則 |` */
const RULE_ROW = /^\| ([A-Z]+-\d{3}) \|/;

/** 測試名稱：`it('PAR-001 …'`、`it('PAR-001, PAR-002 …'` */
const TEST_TITLE = /\bit(?:\.[a-z]+)*\(\s*['`]([^'`]*)/g;

/** 測試的修飾：`it.skip(`、`it.only(`、`it.todo(` */
const TEST_MODIFIER = /\b(?:it|describe)\.(skip|only|todo)\b/;

/** 讀出規格定義的規則編號 */
const readRules = (): string[] => {
    return fs.readFileSync(path.join(ROOT, 'SPEC.md'), 'utf8').split('\n').flatMap((line) => {
        const matched = RULE_ROW.exec(line);
        return matched ? [matched[1]] : [];
    });
};

/**
 * 列出資料夾底下所有的測試檔（含子資料夾；路徑相對於套件根目錄）
 * @param dir 相對於套件根目錄的資料夾
 */
const listSpecFiles = (dir: string): string[] => {
    return fs.readdirSync(path.join(ROOT, dir), {withFileTypes: true}).flatMap((entry) => {
        const relative = `${dir}/${entry.name}`;
        if (entry.isDirectory()) return listSpecFiles(relative);
        return /\.spec\.ts$/.test(entry.name) && entry.name !== SELF ? [relative] : [];
    }).sort();
};

/** 讀出每支測試檔的內容 */
const readSpecFiles = (): Array<{file: string; text: string}> => {
    return listSpecFiles('src').map((file) => ({file, text: fs.readFileSync(path.join(ROOT, file), 'utf8')}));
};

/** 讀出每個測試名稱開頭的規則編號 */
const readTestedRules = (): Array<{file: string; title: string; ids: string[]}> => {
    return readSpecFiles().flatMap(({file, text}) => {
        const cases: Array<{file: string; title: string; ids: string[]}> = [];
        let matched = TEST_TITLE.exec(text);
        while (matched) {
            const title = matched[1];
            const leading = /^((?:[A-Z]+-\d{3}[ ,]+)+)/.exec(title);
            cases.push({file, title, ids: leading ? leading[1].split(/[ ,]+/).filter(Boolean) : []});
            matched = TEST_TITLE.exec(text);
        }
        return cases;
    });
};

describe('規格與測試的對應', () => {
    it('規則編號不重複', () => {
        const rules = readRules();

        expect(rules.length).toBeGreaterThan(0);
        expect(rules.filter((id, index) => rules.indexOf(id) !== index)).toEqual([]);
    });

    it('每條規則至少有一個測試', () => {
        const tested = readTestedRules().flatMap((testCase) => testCase.ids);

        expect(readRules().filter((id) => tested.indexOf(id) < 0)).toEqual([]);
    });

    it('每個測試的名稱都以存在的規則編號開頭', () => {
        const rules = readRules();
        const strays = readTestedRules()
            .filter((testCase) => testCase.ids.length === 0 || testCase.ids.some((id) => rules.indexOf(id) < 0))
            .map((testCase) => `${testCase.file}: ${testCase.title}`);

        expect(strays).toEqual([]);
    });

    it('沒有被跳過或單獨執行的測試', () => {
        const flagged = readSpecFiles().filter(({text}) => TEST_MODIFIER.test(text)).map(({file}) => file);

        expect(flagged).toEqual([]);
    });
});
