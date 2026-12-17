//! Lokales CPU-MLP für 478 Gesichtslandmarken relativ zur Nasenspitze (Punkt 1).
//! train TRAIN.json TEST.json MODELL.json
//! predict MODELL.json AUDIO.json AUSGABE.json
//! benchmark MODELL.json TEST.json
//! Audio ohne Frames wird bei der Vorhersage mit 50 Hz ausgewertet.

use serde::{Deserialize, Serialize};
use std::{env, error::Error, fs, hint::black_box, io::Write, time::Instant};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
const D: usize = 478 * 3;
const H: usize = 12;
const F: usize = 13;
const RATE: usize = 16_000;
const LIMIT: u64 = 128 * 1024 * 1024;
type Features = [f64; F];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Recording {
    topology: String,
    version: u8,
    sample_rate: usize,
    pcm: Vec<i16>,
    #[serde(default)]
    frames: Vec<Frame>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Frame {
    sample: usize,
    xyz: Vec<f32>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Model {
    version: u8,
    sample_rate: usize,
    reference_point: usize,
    mean: Vec<f64>,
    input: [Features; H],
    output: Vec<[f64; H]>,
    bias: Vec<f64>,
}

fn read<T: serde::de::DeserializeOwned>(path: &str) -> Result<T> {
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err("Keine reguläre Datei oder größer als 128 MiB.".into());
    }
    Ok(serde_json::from_reader(std::io::BufReader::new(file))?)
}

fn save(path: &str, value: &impl Serialize) -> Result<()> {
    let data = serde_json::to_vec(value)?;
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    file.write_all(&data)?;
    file.sync_all()?;
    Ok(())
}

impl Recording {
    fn validate(&self, labeled: bool) -> Result<()> {
        if self.version != 1
            || self.sample_rate != RATE
            || self.pcm.is_empty()
            || self.pcm.len() > RATE * 13
            || self.topology != "mediapipe-face-landmarker-478"
            || self.frames.len() > 120
        {
            return Err("Erwartet werden Version 1 und nichtleeres 16-kHz-PCM.".into());
        }
        if labeled && self.frames.len() < 2 {
            return Err("Gesichtslandmarken fehlen.".into());
        }
        let mut previous = None;
        for frame in &self.frames {
            if frame.sample >= self.pcm.len() || previous.is_some_and(|p| p >= frame.sample) {
                return Err("Framepositionen müssen im PCM liegen und streng steigen.".into());
            }
            if frame.xyz.len() != D || frame.xyz.iter().any(|v| !v.is_finite()) {
                return Err("Jeder Frame benötigt 478 endliche XYZ-Punkte.".into());
            }
            previous = Some(frame.sample);
        }
        Ok(())
    }
}

fn split(train: &Recording, test: &Recording) -> Result<()> {
    train.validate(true)?;
    test.validate(true)?;
    if train.frames.len() < 2 || train.pcm == test.pcm {
        return Err("Mindestens zwei Trainingsframes und getrennte Aufnahmen nötig.".into());
    }
    Ok(())
}

fn relative(frame: &Frame, i: usize) -> f64 {
    f64::from(frame.xyz[i]) - f64::from(frame.xyz[3 + i % 3])
}

fn features(pcm: &[i16], sample: usize) -> Features {
    let mut x = [0.0; F];
    x[0] = 1.0;
    // Drei kausale 20-ms-Fenster, links mit Stille aufgefüllt.
    for k in 0..3 {
        let end = (sample + 1).saturating_sub(k * 320);
        let mut prev = 0.0_f64;
        let j = 1 + k * 4;
        for &s in &pcm[end.saturating_sub(320)..end] {
            let v = f64::from(s) / 32768.0;
            x[j] += v * v;
            x[j + 1] += v.abs();
            x[j + 2] += (v - prev).abs();
            x[j + 3] += if v * prev < 0.0 { 1.0 } else { 0.0 };
            prev = v;
        }
        x[j] = (1.0 + 100.0 * (x[j] / 320.0).sqrt()).ln() / 4.62;
        for value in &mut x[j + 1..j + 4] {
            *value /= 320.0;
        }
    }
    x
}

fn dot<const N: usize>(a: &[f64; N], b: &[f64; N]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

impl Model {
    fn validate(&self) -> Result<()> {
        if self.version != 1
            || self.sample_rate != RATE
            || self.reference_point != 1
            || self.mean.len() != D
            || self.output.len() != D
            || self.bias.len() != D
            || self
                .input
                .iter()
                .flatten()
                .chain(self.output.iter().flatten())
                .chain(&self.mean)
                .chain(&self.bias)
                .any(|x| !x.is_finite())
        {
            return Err("Ungültiges Modell oder numerischer Trainingsfehler.".into());
        }
        Ok(())
    }

    fn hidden(&self, x: &Features) -> [f64; H] {
        std::array::from_fn(|i| dot(&self.input[i], x).tanh())
    }

    fn predict(&self, x: &Features) -> Vec<f64> {
        let h = self.hidden(x);
        (0..D)
            .map(|i| self.mean[i] + self.bias[i] + dot(&self.output[i], &h))
            .collect()
    }

    fn fit(r: &Recording) -> Result<Self> {
        r.validate(true)?;
        let mut seed = 41_u64;
        let mut weight = || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
            (seed >> 11) as f64 / 9007199254740992.0 - 0.5
        };
        let mut m = Self {
            version: 1,
            sample_rate: RATE,
            reference_point: 1,
            mean: vec![0.0; D],
            bias: vec![0.0; D],
            input: std::array::from_fn(|_| std::array::from_fn(|_| weight())),
            output: vec![[0.0; H]; D],
        };
        let xs: Vec<_> = r
            .frames
            .iter()
            .map(|f| features(&r.pcm, f.sample))
            .collect();
        for f in &r.frames {
            for (i, v) in m.mean.iter_mut().enumerate() {
                *v += relative(f, i) / r.frames.len() as f64;
            }
        }
        let mut order: Vec<_> = (0..xs.len()).collect();
        for epoch in 0..60 {
            for i in (1..order.len()).rev() {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                order.swap(i, ((seed >> 32) as usize) % (i + 1));
            }
            let lr = 0.06 / (1.0 + epoch as f64 * 0.04);
            for &n in &order {
                let x = &xs[n];
                let h = m.hidden(x);
                let mut grad = [0.0; H];
                for (i, row) in m.output.iter_mut().enumerate() {
                    let e = m.mean[i] + m.bias[i] + dot(row, &h) - relative(&r.frames[n], i);
                    for j in 0..H {
                        grad[j] += e * row[j];
                        row[j] -= lr * e * h[j];
                    }
                    m.bias[i] -= lr * e;
                }
                for j in 0..H {
                    let delta = (grad[j] / D as f64).clamp(-1.0, 1.0) * (1.0 - h[j] * h[j]);
                    for (w, v) in m.input[j].iter_mut().zip(x) {
                        *w -= lr * delta * v;
                    }
                }
            }
            m.validate()?;
        }
        Ok(m)
    }
}

fn evaluate(m: &Model, r: &Recording) -> Result<(f64, f64)> {
    r.validate(true)?;
    let (mut model, mut baseline) = (0.0, 0.0);
    for f in &r.frames {
        let y = m.predict(&features(&r.pcm, f.sample));
        for (i, p) in y.iter().enumerate() {
            let target = relative(f, i);
            model += (p - target).powi(2);
            baseline += (m.mean[i] - target).powi(2);
        }
    }
    let count = (r.frames.len() * D) as f64;
    let scores = ((model / count).sqrt(), (baseline / count).sqrt());
    if !scores.0.is_finite() || !scores.1.is_finite() {
        return Err("Numerischer Fehler bei der Auswertung.".into());
    }
    println!(
        "RMSE Modell {:.8}, Trainingsmittel {:.8}",
        scores.0, scores.1
    );
    Ok(scores)
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    match args.as_slice() {
        [cmd, train, test, out] if cmd == "train" => {
            let (a, b) = (read(train)?, read(test)?);
            split(&a, &b)?;
            let start = Instant::now();
            let m = Model::fit(&a)?;
            println!("Training mit {} Frames in {:.3} s", a.frames.len(), start.elapsed().as_secs_f64());
            evaluate(&m, &b)?;
            save(out, &m)
        }
        [cmd, model, audio, out] if cmd == "predict" => {
            let m: Model = read(model)?;
            let r: Recording = read(audio)?;
            m.validate()?;
            r.validate(false)?;
            let samples: Vec<_> = if r.frames.is_empty() {
                (0..r.pcm.len()).step_by(320).collect()
            } else {
                r.frames.iter().map(|f| f.sample).collect()
            };
            let mut frames = Vec::with_capacity(samples.len());
            for sample in samples {
                let xyz: Vec<_> = m.predict(&features(&r.pcm, sample)).into_iter().map(|v| v as f32).collect();
                if xyz.iter().any(|v| !v.is_finite()) {
                    return Err("Ungültige Vorhersage.".into());
                }
                frames.push(Frame { sample, xyz });
            }
            save(out, &serde_json::json!({"version":1,"sampleRate":RATE,"referencePoint":1,"frames":frames}))
        }
        [cmd, model, test] if cmd == "benchmark" => {
            let m: Model = read(model)?;
            let r: Recording = read(test)?;
            m.validate()?;
            evaluate(&m, &r)?;
            let start = Instant::now();
            for f in r.frames.iter().cycle().take(1000) {
                black_box(m.predict(&features(&r.pcm, f.sample)));
            }
            println!("1000 warme Vorhersagen inkl. Features, Ø {:.4} ms", start.elapsed().as_secs_f64());
            Ok(())
        }
        _ => Err("Aufruf: train TRAIN TEST MODELL | predict MODELL AUDIO AUSGABE | benchmark MODELL TEST".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn recording(amplitude: i16) -> Recording {
        let mut pcm = vec![0; 320];
        pcm.extend(vec![amplitude; 320]);
        let mut frames = vec![];
        for sample in [319, 639] {
            let mut xyz = vec![0.25; D];
            xyz[0] += if sample == 319 { -0.1 } else { 0.1 };
            frames.push(Frame { sample, xyz });
        }
        Recording {
            topology: "mediapipe-face-landmarker-478".into(),
            version: 1,
            sample_rate: RATE,
            pcm,
            frames,
        }
    }

    #[test]
    fn learns_and_reloads() -> Result<()> {
        let m = Model::fit(&recording(16000))?;
        let loaded: Model = serde_json::from_slice(&serde_json::to_vec(&m)?)?;
        loaded.validate()?;
        let (error, mean) = evaluate(&loaded, &recording(15999))?;
        assert!(error < mean);
        assert_eq!(&loaded.predict(&features(&[0], 0))[3..6], &[0.0; 3]);
        Ok(())
    }

    #[test]
    fn rejects_duplicates_and_invalid_frames() {
        let a = recording(100);
        let mut b = recording(100);
        b.frames[0].xyz[0] = 0.9;
        assert!(split(&a, &b).is_err());
        b.frames[1].sample = 319;
        assert!(b.validate(true).is_err());
        b.frames[1].sample = 639;
        b.frames[0].xyz.pop();
        assert!(b.validate(true).is_err());
    }
}
