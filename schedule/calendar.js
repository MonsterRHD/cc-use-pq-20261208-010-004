import {arrange} from './itinerary.js';
import {arrangeWalk} from './walk.js';
import {day,findStage} from './program.js';
import {ScheduleError} from './board.js';

function escapeText(value) {
  return String(value).replaceAll('\\','\\\\').replace(/\r?\n/g,'\\n')
    .replaceAll(',','\\,').replaceAll(';','\\;');
}

function isoInstant(minutes) {
  const date = new Date(Date.parse(day + 'T00:00:00+08:00') + minutes * 60_000);
  return date.toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z');
}

export function fold(text) {
  const output = [];
  let line = '';
  let bytes = 0;
  for (const char of text) {
    const count = Buffer.byteLength(char,'utf8');
    if (bytes + count > 75) {
      output.push(line);
      line = ' ';
      bytes = 1;
    }
    line += char;
    bytes += count;
  }
  output.push(line);
  return output.join('\r\n');
}

export function calendar(snapshot,selection,walk=null) {
  if (!selection || selection.version !== snapshot.version) throw new ScheduleError(409,'请按最新赛程重新确认计划');
  if (!Array.isArray(selection.ids) || !selection.ids.length ||
      selection.ids.length > 24 || selection.ids.some(id => typeof id !== 'string') ||
      typeof selection.stepFree !== 'boolean') throw new ScheduleError(400,'需要可导出的场次');
  // 通路安排只影响衔接判断；ICS 仍只包含场次本身，绝不把通道变更写成改期。
  const current = walk
    ? arrangeWalk(snapshot.rows,selection.ids,selection.stepFree,walk)
    : arrange(snapshot.rows,selection.ids,selection.stepFree);
  if (!current.possible) throw new ScheduleError(422,walk ? '当前步行通路下有场次无法赶到，调整后再导出' : '有场次无法赶到，调整后再导出');
  const head = [
    'BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Festival Schedule//Local Edition//ZH',
    'CALSCALE:GREGORIAN','METHOD:PUBLISH',
  ];
  for (const row of current.ordered) {
    head.push('BEGIN:VEVENT','UID:' + day + '.' + row.id + '@festival.local','SEQUENCE:' + snapshot.version,
      'DTSTAMP:' + isoInstant(0),'DTSTART:' + isoInstant(row.start),'DTEND:' + isoInstant(row.end),
      'SUMMARY:' + escapeText(row.title),'LOCATION:' + escapeText(findStage(row.stage).name),
      'DESCRIPTION:' + escapeText('本地演示赛程 · 版本 ' + snapshot.version),'END:VEVENT');
  }
  head.push('END:VCALENDAR');
  return head.map(fold).join('\r\n') + '\r\n';
}
