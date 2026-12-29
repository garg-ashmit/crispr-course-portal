-- Up Migration

-- Older and special codes that are in no scheme any more. Papers still carry them.
ALTER TABLE catalogue.courses DROP CONSTRAINT courses_code_check, ADD CONSTRAINT courses_code_check CHECK (code ~ '^[A-Z]{2,4}F?[0-9]{2,3}$');
INSERT INTO catalogue.courses (code, title) VALUES
  ('CSD301', 'Mini Project I'),
  ('CSD302', 'Mini Project II'),
  ('CSD401', 'Project'),
  ('CSD402', 'Internship'),
  ('CSD403', 'Project / Internship - II'),
  ('CSD404', 'Project Phase-II'),
  ('CSL112', 'Programming Fundamentals'),
  ('CSL312', 'Fundamentals of Computer Networks'),
  ('ECD301', 'Minor Project'),
  ('ECD302', 'Mini Project'),
  ('ECD402', 'Internship'),
  ('ECD403', 'Project'),
  ('ECD404', 'Project / Internship - II'),
  ('ECD406', 'Project'),
  ('ECD407', 'Internship'),
  ('ECD408', 'Project / Internship - II'),
  ('ECE205', 'Applied Signals and Systems'),
  ('ECE206', 'Sensors and Transducers'),
  ('ECE207', 'Workshop II'),
  ('ECE208', 'Electromagnetic Field Theory'),
  ('ECE307', 'DSP and Applications'),
  ('ECE308', 'Modelling for IoT'),
  ('ECE309', 'Microprocessors and Microcontrollers'),
  ('ECE310', 'Communication Systems'),
  ('ECE311', 'Workshop III'),
  ('ECE321', 'Communication Network'),
  ('ECE322', 'Embedded System Design'),
  ('ECE326', 'IoT Security'),
  ('ECEF01', 'Antenna Design and Radiation'),
  ('ECEF02', 'Routing in Wireless Sensor Network'),
  ('ECEF03', 'Sensor Fusion'),
  ('ECL108', 'Electrical Systems'),
  ('ECL111', 'IoT Workshop I'),
  ('ECL112', 'Instrumentation Techniques'),
  ('ECL113', 'Applied Signals and Systems'),
  ('ECL114', 'Sensors and Transducers'),
  ('ECL115', 'Workshop II'),
  ('ECL116', 'Electromagnetic Field Theory'),
  ('ECL117', 'DSP and Applications'),
  ('ECL118', 'Modelling for IoT'),
  ('ECL119', 'Microprocessors and Microcontrollers'),
  ('ECL120', 'Communication Systems'),
  ('ECL121', 'Workshop III'),
  ('ECL122', 'Communication Network'),
  ('ECL123', 'Embedded System Design'),
  ('ECL124', 'IoT Security'),
  ('ECL133', 'Hardware Description Languages'),
  ('ECL137', 'Wireless Communication'),
  ('ECL301', 'Digital Signal Processing'),
  ('ECL302', 'Analog Communication'),
  ('ECL304', 'Control Systems'),
  ('ECL305', 'Electromagnetics'),
  ('ECL306', 'Computer Architecture and Organisation'),
  ('IML418', 'Data Analytics with Python'),
  ('IML422', 'Spread Spectrum Communication and Jamming'),
  ('HUL303', 'Policy, Governance and Development'),
  ('MAL401', 'Applied Linear Algebra')
ON CONFLICT (code) DO NOTHING;
UPDATE catalogue.courses SET title = 'Microprocessors and Microcontrollers' WHERE code = 'ECL216';
UPDATE catalogue.courses SET title = 'Electronic Devices and Circuits' WHERE code = 'ECL101';

-- The language check was not sure about the name or the quote: the moderator is told.
ALTER TABLE uploads.uploads ADD COLUMN footer_unsure boolean NOT NULL DEFAULT false;

-- Down Migration

ALTER TABLE uploads.uploads DROP COLUMN footer_unsure;
