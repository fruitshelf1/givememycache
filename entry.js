// SillyTavern loads extensions as ES modules. Share a single runtime across
// the settings panel and the host's optional clean-data action.
import './index.js?gmc=0.2.0-20261222c';
const cleanup = globalThis[Symbol.for('gmc.lifecycle.v2')];
export async function onClean() {
    try {
        if (!cleanup) throw new Error('Cache extension unavailable');
        await cleanup();
    } catch (error) {
        alert('측정 데이터 정리를 완료하지 못했어요. 삭제 전에 연결을 확인하고 전체 초기화를 다시 실행해 주세요.');
        throw error;
    }
}
