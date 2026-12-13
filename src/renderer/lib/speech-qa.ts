import type { VideoSegment } from '../../shared/types.js';

export function getSegmentSpeechQaMeta(seg: VideoSegment) {
  const report = seg.speechQaReport;
  const title = [report?.summary, seg.status === 'ready' ? '可合并，试听后可自行重跑' : ''].filter(Boolean).join(' · ');
  const amber = 'border-amber-300 bg-amber-50 text-amber-800';
  if (seg.speechQaStatus === 'retrying') {
    return { label: '疑似漏读 · 补跑 1/1', badgeClass: amber, title };
  }
  if (seg.speechQaStatus === 'failed' || report?.severity === 'fail') {
    const label = report?.status === 'missing_speech' ? '未检测到人声'
      : report?.reasonCodes.includes('speech_cutoff_at_eof') ? '疑似截尾' : '疑似漏读';
    return { label, badgeClass: 'border-red-300 bg-red-50 text-red-700', title };
  }
  if (seg.speechQaStatus === 'warn' || report?.severity === 'warn') {
    const label = report?.reasonCodes.some(c => c.includes('alignment') || c === 'trailing_speech_unaligned')
      ? '对齐偏低 · 建议复听' : report?.reasonCodes.includes('analysis_unavailable') ? '未能核对' : '建议复听';
    return { label, badgeClass: amber, title };
  }
  return report?.passed || seg.speechQaStatus === 'passed'
    ? { label: '语音核对通过', badgeClass: 'border-emerald-200 bg-emerald-50 text-emerald-700', title }
    : null;
}
