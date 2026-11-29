# Deploy host maintenance

Every deployment pulls new images; old ones stay on disk until removed. Install on every host with
`deploymentEnabled` (iithawk-app-vm, employeehub-a1-20260816-1640):

```bash
sudo install -m 0644 infrabridge-image-prune.service infrabridge-image-prune.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now infrabridge-image-prune.timer
```

It removes only images no container uses that are older than 3 days, and old build cache. Container
logs are bounded per container (json-file, 10 MB × 3) by the generated Compose file.
