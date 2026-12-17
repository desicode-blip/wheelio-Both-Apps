"""Private Firebase Storage object access and the existing photo-check service."""

import base64
import json
import os
import re
from datetime import timedelta
from urllib.parse import quote
from urllib.request import Request, urlopen
from uuid import uuid4

import firebase_admin
import google.auth
from firebase_admin import storage
from google.api_core.exceptions import NotFound
from google.auth.credentials import AnonymousCredentials
from google.auth.transport.requests import Request as AuthRequest
from google.cloud.storage import Client as StorageClient
from google.oauth2 import id_token

from locations import DomainError

IMAGE_TYPES = ("image/jpeg", "image/png", "image/webp")
AUDIO_TYPES = ("audio/mp4", "audio/aac")
VIDEO_TYPES = ("video/mp4", "video/quicktime")


class StorageEvidence:
    def __init__(self, app=None):
        self._app = app

    def _bucket(self):
        app = self._app or firebase_admin.get_app()
        host = os.environ.get("STORAGE_EMULATOR_HOST", "")
        if re.fullmatch(r"http://(localhost|127\.0\.0\.1):[0-9]+", host) and (app.project_id or "").startswith("demo-"):
            client = StorageClient(project=app.project_id, credentials=AnonymousCredentials(), extra_headers={"Authorization": "Bearer owner"})
            return client.bucket(f"{app.project_id}.appspot.com")
        return storage.bucket(app=app)

    def metadata(self, path):
        blob = self._bucket().blob(path)
        try:
            blob.reload(timeout=15)
        except NotFound:
            return None
        return {"contentType": blob.content_type, "size": blob.size or 0, "generation": str(blob.generation) if blob.generation is not None else None}

    def read(self, path, generation=None):
        generation = int(generation) if generation is not None else None
        return self._bucket().blob(path, generation=generation).download_as_bytes(if_generation_match=generation, timeout=25)

    def open(self, path, generation):
        generation = int(generation) if generation is not None else None
        blob = self._bucket().blob(path, generation=generation)
        return blob.open("rb", chunk_size=1024 * 1024, if_generation_match=generation, timeout=30)

    def delete_prefix(self, prefix):
        for blob in self._bucket().list_blobs(prefix=prefix):
            try:
                blob.delete(if_generation_match=blob.generation, timeout=20)
            except NotFound:
                pass

    def signed_url(self, path, generation=None):
        """Return access to this object only, using the existing download-token fallback."""
        bucket = self._bucket()
        blob = bucket.blob(path, generation=int(generation) if generation else None)
        emulator = os.environ.get("STORAGE_EMULATOR_HOST", "")
        if not emulator:
            try:
                credential, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/cloud-platform"])
                credential.refresh(AuthRequest())
                return blob.generate_signed_url(version="v4", method="GET", expiration=timedelta(days=7) - timedelta(minutes=1),
                                               service_account_email=credential.service_account_email, access_token=credential.token)
            except Exception:
                pass
        blob.reload(timeout=15)
        metadata = dict(blob.metadata or {})
        token = next((value for value in metadata.get("firebaseStorageDownloadTokens", "").split(",") if value), None)
        if token is None:
            token = str(uuid4())
            blob.metadata = {**metadata, "firebaseStorageDownloadTokens": token}
            blob.patch(if_generation_match=blob.generation, if_metageneration_match=blob.metageneration, timeout=15)
        endpoint = emulator if re.fullmatch(r"http://(localhost|127\.0\.0\.1):[0-9]+", emulator) else "https://firebasestorage.googleapis.com"
        return f"{endpoint}/v0/b/{bucket.name}/o/{quote(path, safe='')}?alt=media&token={quote(token, safe='')}"


def media_accepted(meta, allowed, max_mb, *, allow_empty=False):
    return bool(meta and meta.get("contentType") in allowed and (0 if allow_empty else 1) <= meta.get("size", 0) <= max_mb * 1024 * 1024)


def photo_mode_enabled(config, mode):
    if config.get("enabled") is not True or mode not in ("test", "live"):
        return False
    if "paymentModes" not in config:
        return config.get("paymentMode") == mode
    modes = config["paymentModes"]
    return isinstance(modes, list) and 1 <= len(modes) <= 2 and all(value in ("test", "live") for value in modes) and len(set(modes)) == len(modes) and mode in modes


def post_json(url, data, *, timeout, headers=None, bearer=None, open_url=urlopen):
    request = Request(url, data=json.dumps(data).encode(), headers={"Content-Type": "application/json", **(headers or {})}, method="POST")
    if bearer:
        request.add_unredirected_header("Authorization", f"Bearer {bearer}")
    with open_url(request, timeout=timeout) as response:
        return json.load(response)


class PrivatePhotoChecks:
    def __init__(self, db):
        self._db = db

    def request(self, action, data):
        config = self._db.document("privateConfig/photoChecks").get().to_dict() or {}
        url = config.get("url")
        if config.get("enabled") is not True or not isinstance(url, str):
            raise DomainError("failed-precondition", "Photo checks are awaiting configuration.")
        local = os.environ.get("FUNCTIONS_EMULATOR") == "true" and firebase_admin.get_app().project_id.startswith("demo-") and bool(
            re.fullmatch(r"http://(127\.0\.0\.1|localhost):[0-9]+", url)
        )
        if not local and not re.fullmatch(r"https://[a-z0-9.-]+\.run\.app", url):
            raise DomainError("failed-precondition", "Photo checks are awaiting configuration.")
        try:
            bearer = None if local else id_token.fetch_id_token(AuthRequest(), url)
            return post_json(f"{url}/{action}", data, timeout=35, bearer=bearer)
        except Exception:
            message = "The local photo check is unavailable." if local else "Photo checking is temporarily unavailable. Try again or request help."
            raise DomainError("unavailable", message) from None

    def quality(self, image):
        return self.request("quality", {"capture": base64.b64encode(image).decode("ascii")})

    def compare(self, reference, capture):
        return self.request("compare", {"reference": base64.b64encode(reference).decode("ascii"), "capture": base64.b64encode(capture).decode("ascii")})
