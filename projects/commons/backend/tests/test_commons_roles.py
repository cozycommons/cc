from types import SimpleNamespace

import httpx
import pytest
from fastapi import HTTPException
from postgrest.exceptions import APIError

from commons_roles import role_rpc, user_role


class Client:
    def __init__(self, *answers):
        self.answers = list(answers)
        self.calls = []

    def rpc(self, name, params):
        self.calls.append((name, params))
        return self

    def execute(self):
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return SimpleNamespace(data=answer)


def test_role_lookup_survives_one_dropped_connection():
    client = Client(httpx.RemoteProtocolError("Server disconnected"), "admin")
    assert user_role(client, "u1") == "admin"
    assert client.calls == [("commons_get_role", {"p_user_id": "u1"})] * 2


def test_role_lookup_fails_closed_when_it_keeps_failing():
    client = Client(httpx.RemoteProtocolError("gone"), httpx.RemoteProtocolError("gone"))
    with pytest.raises(HTTPException) as failure:
        user_role(client, "u1")
    assert failure.value.status_code == 503
    assert len(client.calls) == 2


@pytest.mark.parametrize("error, status", [
    (APIError({"code": "PT403", "message": "no"}), 403),
    (httpx.ReadTimeout("slow"), 503),
])
def test_role_lookup_does_not_repeat_a_refusal_or_a_timeout(error, status):
    client = Client(error)
    with pytest.raises(HTTPException) as failure:
        user_role(client, "u1")
    assert failure.value.status_code == status
    assert len(client.calls) == 1


def test_role_changes_are_never_repeated():
    client = Client(httpx.RemoteProtocolError("gone"))
    with pytest.raises(HTTPException):
        role_rpc(client, "commons_set_role", {})
    assert len(client.calls) == 1
