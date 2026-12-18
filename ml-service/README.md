# Superdarts ML Service

Self-hosted FastAPI + OpenCV + PyTorch (CUDA/CPU) container for collecting calibrated dartboard training visits from Superdarts, running automatic OpenCV board calibration, and training/evaluating a dart-tip localization model at data milestones.

## Run with Docker Compose

```bash
echo "ML_API_KEY=$(openssl rand -hex 24)" > .env
docker compose up -d --build
```

The service listens on `127.0.0.1:8787` and stores frames, SQLite metadata, and model checkpoints in `./data`.

## Expose over Tailscale HTTPS (tailnet-only)

iOS Safari requires HTTPS for camera access and blocks mixed-content requests from an HTTPS Superdarts site. Expose the service privately to your tailnet:

```bash
tailscale serve --bg --https=8445 http://127.0.0.1:8787
```

Then open **Profile → Autoscoring** (`/settings/ml`) in Superdarts, paste your Tailscale HTTPS URL (e.g. `https://<host>.ts.net:8445`) and the `ML_API_KEY` from `.env`, and click **Save & test**.

## Run tests

```bash
docker compose exec superdarts-ml pytest -v
```
