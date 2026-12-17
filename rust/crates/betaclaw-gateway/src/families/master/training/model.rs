mod neural;

use neural::Network;
use serde::{Deserialize, Serialize};

const FEATURES: usize = 16;
const STEPS: u16 = 40;
const ITERATIONS: usize = 16;
const LEARNING_RATE: f64 = 0.045;
const REGULARIZATION: f64 = 0.012;
const NEURAL_VERSION: &str = "motion-mlp-v1";
const RIDGE_VERSION: &str = "motion-ridge-v1";

type Vector = [f64; FEATURES];

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Motion {
    pub(super) yaw: f64,
    pub(super) pitch: f64,
    pub(super) jaw: f64,
    pub(super) blink: f64,
    pub(super) smile: f64,
}

impl Motion {
    pub(super) fn valid(&self) -> bool {
        (-0.3..=0.3).contains(&self.yaw)
            && (-0.3..=0.3).contains(&self.pitch)
            && (0.0..=1.0).contains(&self.jaw)
            && (0.0..=1.0).contains(&self.blink)
            && (0.0..=1.0).contains(&self.smile)
    }

    fn channels(self) -> [f64; 5] {
        [
            self.yaw / 0.3,
            self.pitch / 0.3,
            self.jaw,
            self.blink,
            self.smile,
        ]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Scene {
    Listen,
    Speak,
    Pause,
    Laugh,
    Interrupt,
}

impl Scene {
    fn index(self) -> usize {
        match self {
            Self::Listen => 0,
            Self::Speak => 1,
            Self::Pause => 2,
            Self::Laugh => 3,
            Self::Interrupt => 4,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Split {
    Train,
    Test,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Clip {
    pub(super) id: String,
    pub(super) scene: Scene,
    pub(super) split: Split,
    pub(super) rating: u8,
    pub(super) frames: Vec<Motion>,
}

impl Clip {
    fn features(&self) -> Vector {
        let mut features = [0.0; FEATURES];
        features[0] = 1.0;
        features[1 + self.scene.index()] = 1.0;
        let n = self.frames.len() as f64;
        for frame in &self.frames {
            for (i, value) in frame.channels().iter().enumerate() {
                features[6 + i] += value / n;
            }
        }
        for pair in self.frames.windows(2) {
            let from = pair[0].channels();
            let to = pair[1].channels();
            for i in 0..5 {
                let range = if i < 2 { 2.0 } else { 1.0 };
                features[11 + i] += (to[i] - from[i]).abs() / ((n - 1.0) * range);
            }
        }
        features
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Status {
    Running,
    Ready,
    Cancelled,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sample {
    id: String,
    split: Split,
    rating: u8,
    features: Vector,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    score: Option<f64>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Job {
    pub(super) id: String,
    pub(super) status: Status,
    pub(super) gain: f64,
    pub(super) baseline_id: Option<String>,
    pub(super) progress: u16,
    pub(super) steps: u16,
    pub(super) weights: Vector,
    pub(super) test_mae: Option<f64>,
    pub(super) baseline_mae: Option<f64>,
    model_version: String,
    frame_ms: u16,
    iterations_per_step: usize,
    learning_rate: f64,
    regularization: f64,
    baseline_weights: Vector,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    network: Option<Network>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    baseline_network: Option<Network>,
    samples: Vec<Sample>,
    train_count: usize,
    test_count: usize,
}

fn predict(weights: &Vector, features: &Vector) -> f64 {
    weights.iter().zip(features).map(|(w, x)| w * x).sum()
}

impl Job {
    pub(super) fn new(
        id: String,
        gain: f64,
        clips: &[Clip],
        baseline: Option<&Self>,
    ) -> Result<Self, &'static str> {
        let train: Vec<_> = clips
            .iter()
            .filter(|clip| clip.split == Split::Train)
            .collect();
        let test_count = clips.len() - train.len();
        if train.len() < 3 || test_count == 0 {
            return Err("Mindestens drei Trainingsclips und ein Testclip erforderlich.");
        }
        if train.iter().all(|clip| clip.rating == train[0].rating) {
            return Err("Die Trainingsclips benötigen unterschiedliche Bewertungen.");
        }
        if let Some(job) = baseline {
            job.validate_model()?;
        }
        let mut weights = [0.0; FEATURES];
        weights[0] =
            train.iter().map(|clip| f64::from(clip.rating)).sum::<f64>() / train.len() as f64;
        let samples = clips
            .iter()
            .map(|clip| Sample {
                id: clip.id.clone(),
                split: clip.split,
                rating: clip.rating,
                features: clip.features(),
                score: None,
            })
            .collect();
        Ok(Self {
            id,
            status: Status::Running,
            gain,
            baseline_id: baseline.map(|job| job.id.clone()),
            progress: 0,
            steps: STEPS,
            weights,
            test_mae: None,
            baseline_mae: None,
            model_version: NEURAL_VERSION.to_owned(),
            frame_ms: 100,
            iterations_per_step: ITERATIONS,
            learning_rate: LEARNING_RATE,
            regularization: REGULARIZATION,
            baseline_weights: baseline.map_or(weights, |job| job.weights),
            network: Some(Network::new(weights[0])),
            baseline_network: baseline.and_then(|job| job.network.clone()),
            samples,
            train_count: train.len(),
            test_count,
        })
    }

    pub(super) fn contains(&self, id: &str) -> bool {
        self.samples.iter().any(|sample| sample.id == id)
    }

    pub(super) fn matches(&self, clips: &[Clip]) -> bool {
        self.samples.len() == clips.len()
            && self.samples.iter().zip(clips).all(|(sample, clip)| {
                sample.id == clip.id && sample.split == clip.split && sample.rating == clip.rating
            })
    }

    fn validate_model(&self) -> Result<(), &'static str> {
        match (self.model_version.as_str(), self.network.as_ref()) {
            (NEURAL_VERSION, Some(_)) | (RIDGE_VERSION, None) => Ok(()),
            _ => Err("Unbekanntes oder unvollständiges Gestenmodell."),
        }
    }

    fn evaluate(&mut self) -> Result<(), &'static str> {
        let mut error = 0.0;
        let mut baseline_error = 0.0;

        for sample in &mut self.samples {
            let score = match &self.network {
                Some(network) => network.score(&sample.features),
                None => predict(&self.weights, &sample.features),
            };
            if !score.is_finite() {
                return Err("Ungültige Gestenbewertung.");
            }

            if sample.split == Split::Train {
                if self.network.is_some() {
                    // Preserve the raw ranking even outside the rating range.
                    sample.score = Some(score);
                }
                continue;
            }

            let reference = match &self.baseline_network {
                Some(network) => network.score(&sample.features),
                None => predict(&self.baseline_weights, &sample.features),
            };
            if !reference.is_finite() {
                return Err("Ungültige Referenzbewertung.");
            }

            let rating = f64::from(sample.rating);
            error += (score.clamp(1.0, 5.0) - rating).abs();
            baseline_error += (reference.clamp(1.0, 5.0) - rating).abs();
        }

        self.test_mae = Some(error / self.test_count as f64);
        self.baseline_mae = Some(baseline_error / self.test_count as f64);
        Ok(())
    }

    // Resume persisted jobs created before neural training was introduced.
    fn train_ridge(&mut self) -> Result<(), &'static str> {
        for _ in 0..self.iterations_per_step {
            let mut gradient = [0.0; FEATURES];
            for sample in self.samples.iter().filter(|s| s.split == Split::Train) {
                let residual = predict(&self.weights, &sample.features) - f64::from(sample.rating);
                for (g, x) in gradient.iter_mut().zip(sample.features) {
                    *g += residual * x;
                }
            }
            for (i, (weight, g)) in self.weights.iter_mut().zip(gradient).enumerate() {
                let penalty = if i == 0 {
                    0.0
                } else {
                    self.regularization * *weight
                };
                *weight -= self.learning_rate * (g / self.train_count as f64 + penalty);
                if !weight.is_finite() {
                    return Err("Numerischer Fehler.");
                }
            }
        }
        Ok(())
    }

    pub(super) fn step(&mut self, clips: &[Clip]) -> Result<(), &'static str> {
        if self.status != Status::Running {
            return Ok(());
        }
        self.validate_model()?;
        let train_count = self
            .samples
            .iter()
            .filter(|sample| sample.split == Split::Train)
            .count();
        if !self.matches(clips)
            || self.train_count == 0
            || self.test_count == 0
            || train_count != self.train_count
            || self.samples.len() - train_count != self.test_count
            || self.progress >= self.steps
        {
            return Err("Ungültiger Datensatz.");
        }

        match &mut self.network {
            Some(network) => network.train(
                &self.samples,
                self.iterations_per_step,
                self.learning_rate,
                self.regularization,
            )?,
            None => self.train_ridge()?,
        }

        self.progress += 1;
        if self.progress == self.steps {
            self.evaluate()?;
            self.status = Status::Ready;
        }
        Ok(())
    }
}
