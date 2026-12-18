'use strict';
// 분리된 라우트 공통: '이 요청은 내가 처리하지 않음' 표시(다음 라우트로)
module.exports = { NEXT: Symbol.for('dashpic.route.next') };
