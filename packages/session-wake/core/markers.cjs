'use strict';

// These formats are also understood by already-installed bridges and hooks.
const invitationMarker = id => '[TASK-DISPATCH-INVITE:' + id + ']';
const wakeMarker = token => 'TASK-DISPATCH-WAKE:' + token;

function hasUserMarker(info, token, allowBare = false) {
  return (info.turns || []).some(turn => (turn.items || []).some(item =>
    item.type === 'userMessage' && (item.content || []).some(part =>
      typeof part.text === 'string' && (part.text.includes(token) ||
        (allowBare && part.text === token.slice(1, -1))))));
}

module.exports = {invitationMarker, wakeMarker, hasUserMarker};
