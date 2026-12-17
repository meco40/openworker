//! Deterministic CPU regression for rated motion clips.
//! Learns gesture preferences, not mesh deformation or audio synthesis.

use serde::{Deserialize, Serialize};

use super::{predict, Sample, Split, Vector, FEATURES};

const HIDDEN: usize = 8;
const SEED: u64 = 0x4d36_4153_5452_4101;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Network {
    input: [Vector; HIDDEN],
    output: [f64; HIDDEN],
    bias: f64,
}

impl Network {
    pub(super) fn new(mean: f64) -> Self {
        let mut seed = SEED;
        let mut next = || {
            seed = seed
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            let unit = (seed >> 11) as f64 / 9_007_199_254_740_992.0;
            (2.0 * unit - 1.0) * 0.45
        };

        let mut input = [[0.0; FEATURES]; HIDDEN];
        for row in &mut input {
            // Feature zero is the constant input for the hidden bias.
            for weight in row.iter_mut().skip(1) {
                *weight = next();
            }
        }

        Self {
            input,
            output: std::array::from_fn(|_| next()),
            bias: mean,
        }
    }

    fn forward(&self, features: &Vector) -> ([f64; HIDDEN], f64) {
        let hidden = std::array::from_fn(|i| predict(&self.input[i], features).tanh());
        let value = self
            .output
            .iter()
            .zip(hidden)
            .fold(self.bias, |sum, (weight, activation)| {
                sum + weight * activation
            });

        (hidden, value)
    }

    pub(super) fn score(&self, features: &Vector) -> f64 {
        self.forward(features).1
    }

    pub(super) fn train(
        &mut self,
        samples: &[Sample],
        iterations: usize,
        learning_rate: f64,
        regularization: f64,
    ) -> Result<(), &'static str> {
        let count = samples
            .iter()
            .filter(|sample| sample.split == Split::Train)
            .count();

        if count == 0 {
            return Err("Keine Trainingsclips vorhanden.");
        }

        let scale = 1.0 / count as f64;

        for _ in 0..iterations {
            let mut input_gradient = [[0.0; FEATURES]; HIDDEN];
            let mut output_gradient = [0.0; HIDDEN];
            let mut bias_gradient = 0.0;

            for sample in samples.iter().filter(|s| s.split == Split::Train) {
                let (hidden, value) = self.forward(&sample.features);
                let residual = value - f64::from(sample.rating);
                bias_gradient += residual;

                for (i, activation) in hidden.into_iter().enumerate() {
                    output_gradient[i] += residual * activation;
                    let delta = residual * self.output[i] * (1.0 - activation * activation);

                    for (gradient, feature) in input_gradient[i].iter_mut().zip(sample.features) {
                        *gradient += delta * feature;
                    }
                }
            }

            // Full-batch update. Both gradients use the same parameter snapshot.
            self.bias -= learning_rate * bias_gradient * scale;

            for (weight, gradient) in self.output.iter_mut().zip(output_gradient) {
                *weight -= learning_rate * (gradient * scale + regularization * *weight);
            }

            for (row, gradients) in self.input.iter_mut().zip(input_gradient) {
                for (i, (weight, gradient)) in row.iter_mut().zip(gradients).enumerate() {
                    let penalty = if i == 0 {
                        0.0
                    } else {
                        regularization * *weight
                    };
                    *weight -= learning_rate * (gradient * scale + penalty);
                }
            }

            if !self.bias.is_finite()
                || !self.output.iter().all(|weight| weight.is_finite())
                || !self.input.iter().flatten().all(|weight| weight.is_finite())
            {
                return Err("Numerischer Fehler beim neuronalen Training.");
            }
        }

        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(value: f64, rating: u8, split: Split) -> Sample {
        let mut features = [0.0; FEATURES];
        features[0] = 1.0;
        features[1] = 1.0;
        features[10] = value;

        Sample {
            id: value.to_string(),
            split,
            rating,
            features,
            score: None,
        }
    }

    #[test]
    fn backpropagation_updates_both_layers() {
        let samples = [
            sample(0.1, 1, Split::Train),
            sample(0.5, 3, Split::Train),
            sample(0.9, 5, Split::Train),
        ];
        let mut network = Network::new(3.0);
        let before = network.clone();

        network.train(&samples, 1, 0.045, 0.0).unwrap();

        assert_ne!(network.input, before.input);
        assert_ne!(network.output, before.output);
    }

    #[test]
    fn deterministic_training_ignores_test_features_and_labels() {
        let mut samples = [
            sample(0.1, 1, Split::Train),
            sample(0.5, 3, Split::Train),
            sample(0.9, 5, Split::Train),
            sample(0.8, 5, Split::Test),
        ];
        let mut first = Network::new(3.0);
        let mut second = Network::new(3.0);

        first.train(&samples, 640, 0.045, 0.012).unwrap();
        samples[3] = sample(0.02, 1, Split::Test);
        second.train(&samples, 640, 0.045, 0.012).unwrap();

        assert_eq!(first, second);
        assert!(first.score(&samples[2].features) > first.score(&samples[0].features));
    }

    #[test]
    fn learns_nonlinear_preferences() {
        let samples = [
            sample(0.0, 1, Split::Train),
            sample(0.25, 4, Split::Train),
            sample(0.5, 5, Split::Train),
            sample(0.75, 4, Split::Train),
            sample(1.0, 1, Split::Train),
        ];
        let mut network = Network::new(3.0);
        network.train(&samples, 8_000, 0.045, 0.0001).unwrap();

        let middle = network.score(&samples[2].features);
        assert!(middle > network.score(&samples[0].features) + 1.0);
        assert!(middle > network.score(&samples[4].features) + 1.0);
    }

    #[test]
    fn rejects_missing_training_data_and_non_finite_updates() {
        let mut network = Network::new(3.0);
        let test = [sample(0.5, 5, Split::Test)];
        assert!(network.train(&test, 1, 0.045, 0.012).is_err());

        let invalid = [sample(f64::NAN, 1, Split::Train)];
        assert!(network.train(&invalid, 1, 0.045, 0.012).is_err());
    }
}
