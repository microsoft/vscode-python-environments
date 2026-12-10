from app import app


def test_home_route() -> None:
    client = app.test_client()
    response = client.get("/")
    assert response.status_code == 200
    assert b"Hello, Flask!" in response.data
