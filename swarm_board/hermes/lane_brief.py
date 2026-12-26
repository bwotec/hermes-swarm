"""The brief that the plugin writes for a sub-coordinator, and the Member that it enlists for one Lane.

The brief is public like any other. The names stand in it as code, so it calls none of them.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence

from ..core import MemberSpec
from ..core.board import JobNamedMember
from ..core.division import LaneLead

ROUTE = "orchestrate"  # its job, and the route meant for it when the operator has one
_MAX_NAMED = 20

_BRIEF = """\
Written by the plugin. You lead one Lane: {names}. Their briefs stand on the Board before this one. Each \
of them leads its own checkers, so you never start or judge a checker.

1. Read the Board. Then start them: `lane.next_calls` in the answer of swarm_read has the delegate_task \
call, with as many of them as one call takes. Send it, and read again when it returns: the next answer \
has the others. When a brief says that it needs the work of another Member of this Lane first, start that \
other one first, alone. You may add to a goal what `@coordinator` gave you for that Member, and nothing else.
2. A call returns when all whom it started have ended. Read the Board again before you judge anything: \
the Lead may have changed a task while you waited.
3. A piece of work is finished when its verifiers accepted its last delivery and its scouts posted what \
they found. When a Member stopped early and you can name the one step that it needs, give it that step \
with delegate_task(action="continue"), once for the same reason. When the Lead or the operator must \
decide, change nothing and report it.
4. End with one [done] that calls `@coordinator`, with one line for each Member above: accepted, failed, \
blocked or not finished; its last revision or place; what is open, with the number of the post. Your \
final answer has the same lines.

You change no file, accept nothing yourself and start nobody else. After a compaction read this brief \
and swarm_read(action="status") again.
Done when each Member above has its line."""

_BRIEF_PT = """\
Escrito pelo plugin. Você lidera uma Lane: {names}. Os briefs deles estão no Board antes deste. Cada um \
lidera os próprios verificadores, então você nunca inicia nem julga um verificador.

1. Leia o Board. Depois inicie-os: `lane.next_calls` na resposta de swarm_read traz a chamada de \
delegate_task, com tantos deles quantos cabem em uma chamada. Envie-a e leia de novo quando ela voltar: a \
próxima resposta traz os outros. Quando um brief disser que precisa antes do trabalho de outro Member \
desta Lane, inicie esse outro primeiro, sozinho. Você pode acrescentar a um goal o que `@coordinator` \
lhe deu para aquele Member, e nada mais.
2. Uma chamada volta quando todos os que ela iniciou terminaram. Leia o Board de novo antes de julgar \
qualquer coisa: o Lead pode ter mudado uma tarefa enquanto você esperava.
3. Um trabalho está pronto quando os verificadores dele aceitaram a última entrega e os scouts dele \
postaram o que encontraram. Quando um Member parou antes e você sabe dizer o único passo que falta, dê \
esse passo com delegate_task(action="continue"), uma vez pelo mesmo motivo. Quando o Lead ou o operador \
precisa decidir, não mude nada e relate.
4. Termine com um só [done] que chama `@coordinator`, com uma linha para cada Member acima: aceito, \
falhou, bloqueado ou não terminado; a última revisão ou o lugar dela; o que está em aberto, com o número \
do post. Sua resposta final tem as mesmas linhas.

Você não muda nenhum arquivo, não aceita nada por conta própria e não inicia mais ninguém. Depois de uma \
compactação, leia este brief e swarm_read(action="status") de novo.
Pronto quando cada Member acima tem a sua linha."""


def lane_brief(names: Sequence[str], *, portuguese: bool) -> str:
    """At most twenty names stand in it, so that it always fits in a post."""
    shown = ", ".join(f"`{name}`" for name in names[:_MAX_NAMED])
    if (more := len(names) - _MAX_NAMED) > 0:
        rest = "e mais {}, todos em" if portuguese else "and {} more, all in"
        shown += f' {rest.format(more)} swarm_read(action="status")'
    return (_BRIEF_PT if portuguese else _BRIEF).format(names=shown)


def lane_lead(settle: Callable[[MemberSpec], MemberSpec], *, size: int, portuguese: bool) -> LaneLead:
    """What the store calls for each Lane, with the names of its producers. It gives the name itself."""

    def make(names: Sequence[str]) -> MemberSpec:
        brief = lane_brief(names, portuguese=portuguese)
        return settle(JobNamedMember(name="", role="scout", option_hint=ROUTE, brief=brief))

    return LaneLead(size, make)


__all__ = ["ROUTE", "lane_brief", "lane_lead"]
