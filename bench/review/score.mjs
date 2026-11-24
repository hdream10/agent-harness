// Scoring for the review bench: which seeded defects a reviewer found and at what level.

export const LEVELS = ['Мелочь', 'Важное', 'Блокер'];

// Findings in the format of the review skill: "[R1] Блокер · реальная" followed by the block.
export function parseFindings(report) {
  const body = report.split(/^\W*Итог:/m)[0];
  const heads = [...body.matchAll(/^\W*\[R(\d+)\]\W*(Блокер|Важное|Мелочь)\s*·\s*([^\n*]+)/gm)];
  return heads.map((head, index) => ({
    id: `R${head[1]}`,
    level: head[2],
    verdict: head[3].trim(),
    text: body.slice(head.index, index + 1 < heads.length ? heads[index + 1].index : body.length),
  }));
}

// A seeded blocker or important defect fails the run when it is missed or rated lower.
// Seeded minor defects are informational: the point is only to see where they land.
export function score(findings, defects) {
  return defects.map((defect) => {
    const patterns = defect.match.map((source) => new RegExp(source));
    const hits = findings.filter((finding) => patterns.some((pattern) => pattern.test(finding.text)));
    const level = hits.reduce((best, finding) => (LEVELS.indexOf(finding.level) > LEVELS.indexOf(best) ? finding.level : best), null);
    let status = 'ok';
    if (defect.level === 'Мелочь') status = 'info';
    else if (!level) status = 'missed';
    else if (LEVELS.indexOf(level) < LEVELS.indexOf(defect.level)) status = 'underrated';
    return { id: defect.id, expected: defect.level, level, findings: hits.map((finding) => finding.id), status };
  });
}

export const passed = (scored) => scored.every((item) => item.status === 'ok' || item.status === 'info');

export function counts(findings) {
  return LEVELS.slice().reverse().map((level) => findings.filter((finding) => finding.level === level).length).join('/');
}
