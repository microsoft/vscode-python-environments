"""ASGI config for project_name."""
import os

from django.core.asgi import get_asgi_application

os.environ.setdefault("DJANGO_SETTINGS_MODULE", "project_name.settings")

application = get_asgi_application()
