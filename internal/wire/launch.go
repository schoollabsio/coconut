package wire

// LaunchSpec captures everything needed to start the pi sidecar for a
// workspace.
type LaunchSpec struct {
	Binary string
	Args   []string
	Env    []string // merged over os.Environ
	Dir    string   // workspace cwd
}
