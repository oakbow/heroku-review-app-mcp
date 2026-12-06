# Heroku injects HEROKU_PR_NUMBER into review apps only.
abort 'refusing to run outside a review app' unless ENV['HEROKU_PR_NUMBER']

user = User.find_by!(email: ENV.fetch('TASK_EMAIL'))
user.update!(role: ENV.fetch('TASK_ROLE'))
puts "RESULT=#{{ email: user.email, role: user.role }.to_json}"
