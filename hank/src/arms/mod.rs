pub mod android;
pub mod sim;
pub mod web;

use crate::arm::Arm;

pub fn all() -> Vec<Box<dyn Arm>> {
    vec![Box::new(sim::Sim), Box::new(android::Android), Box::new(web::Web), Box::new(crate::vm::VmArm)]
}
