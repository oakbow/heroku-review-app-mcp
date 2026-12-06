# Replace with whatever marks a review app in your setup; HEROKU_PR_NUMBER is one such variable.
abort 'refusing to run outside a review app' unless ENV['HEROKU_PR_NUMBER']

user = User.find_by!(email: ENV.fetch('TASK_EMAIL'))
user.update!(role: ENV.fetch('TASK_ROLE'))
puts "RESULT=#{{ email: user.email, role: user.role }.to_json}"
